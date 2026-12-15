'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');

const plan = (data) => buildPlan([{ name: 'Sheet1', rows: data }], { defaultSupplier: 'ГБУ «Жилищник района Куркино»' });
function setup() {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const ct = db.listAllContracts().find((c) => c.debt + c.penalty > 0);
  const id = db.createClaimsBulk([ct.id]).created[0];
  db.markPreviewed(id); db.approveClaim(id);
  return { db, ct, id };
}

test('1.5.1: повтор блокируется ДО Outlook (assertNotSent), а запись после реальной отправки не падает', () => {
  const { db, id } = setup();
  db.assertNotSent(id, 'x@y.ru');                         // ещё не отправляли — можно
  db.recordSend(id, 'x@y.ru', '', 'sent', '', 'o@g.ru', { dispatched: true });
  assert.throws(() => db.assertNotSent(id, 'x@y.ru'), /Повторная отправка заблокирована/);
  // письмо уже ушло в Outlook, а запись о нём приходит второй раз — ошибки быть не должно, дубля записи тоже
  assert.doesNotThrow(() => db.recordSend(id, 'x@y.ru', '', 'sent', '', 'o@g.ru', { dispatched: true }));
  assert.equal(db.listSends().filter((s) => s.claim_id === id).length, 1);
  assert.equal(db.getClaim(id).status, 'sent');
  // ручная отметка по-прежнему защищена
  assert.throws(() => db.recordSend(id, 'x@y.ru', ''), /подтверждения|заблокирована/);
});

test('1.5.1: доставленное письмо тоже блокирует повтор', () => {
  const { db, id } = setup();
  db.recordSend(id, 'x@y.ru', '', 'sent');
  db.db.prepare("UPDATE sends SET status='delivered' WHERE claim_id=?").run(id);
  assert.throws(() => db.assertNotSent(id, 'X@Y.ru'), /заблокирована/);
});

test('1.5.1: отправленная претензия (архив) не мешает создать новую по тому же договору', () => {
  const { db, ct, id } = setup();
  db.recordSend(id, 'x@y.ru', '', 'sent');
  assert.equal(db.getClaim(id).status, 'sent');
  assert.equal(db.listAllContracts().find((c) => c.id === ct.id).open_claims, 0);
  const r = db.createClaimsBulk([ct.id]);
  assert.equal(r.created.length, 1); assert.equal(r.skipped.length, 0);
  const n = r.created[0];
  assert.notEqual(n, id);
  assert.notEqual(db.getClaim(n).claim_ref, db.getClaim(id).claim_ref);
  db.markPreviewed(n); db.approveClaim(n);
  assert.doesNotThrow(() => db.assertNotSent(n, 'x@y.ru'));   // новая претензия тому же адресату уходит
  db.recordSend(n, 'x@y.ru', '', 'sent');
  assert.equal(db.listClaims({}).filter((c) => c.status === 'sent').length, 2);
});

test('1.5.1: CRM — история направлений и комментарии потребителя', () => {
  const { db, ct, id } = setup();
  assert.deepEqual(db.consumerHistory(ct.consumer_id).sends, []);
  db.recordSend(id, 'x@y.ru', '', 'sent');
  const h = db.consumerHistory(ct.consumer_id);
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].total, db.getClaim(id).total);
  assert.ok(h.sends[0].sent_at);
  const cid = db.addConsumerComment(ct.consumer_id, '  Звонил, обещал оплатить  ');
  assert.equal(db.consumerHistory(ct.consumer_id).comments[0].text, 'Звонил, обещал оплатить');
  assert.throws(() => db.addConsumerComment(ct.consumer_id, '   '), /Введите текст/);
  db.updateConsumerComment(cid, 'Оплатил частично');
  assert.equal(db.consumerHistory(ct.consumer_id).comments[0].text, 'Оплатил частично');
  db.deleteConsumerComment(cid);
  assert.equal(db.consumerHistory(ct.consumer_id).comments.length, 0);
});

test('1.5.1: комментарии переходят при слиянии карточек и удаляются вместе с потребителем', () => {
  const { db, ct } = setup();
  const other = db.saveConsumer({ full_name: 'Дубль ООО' });
  db.addConsumerComment(other, 'заметка дубля');
  db.mergeConsumers(ct.consumer_id, [other]);
  assert.equal(db.consumerHistory(ct.consumer_id).comments[0].text, 'заметка дубля');
  db.addConsumerComment(ct.consumer_id, 'ещё');
  db.deleteConsumers([ct.consumer_id], { force: true });
  assert.equal(db.db.prepare('SELECT count(*) n FROM consumer_comments').get().n, 0);
});
