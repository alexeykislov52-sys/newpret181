'use strict';
// Регрессионные тесты 1.8.1: ошибки, найденные при проверке версии 1.8.0
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');

const HEAD = ['Название организации', 'Номер договора', 'КП', 'Поставщик', 'ИНН', 'Сумма долга', 'Пени'];
const mk = () => new AppDatabase(':memory:');
const load = (db, rows) => db.applyPlan(buildPlan([{ name: 'Л', rows: [HEAD, ...rows] }]), 't.xlsx');
const one = (db) => db.db.prepare('SELECT id FROM contracts ORDER BY id').get().id;
// претензия, дошедшая до статуса «Отправлена»
function sentClaim(db, contractId, email = 'a@a.ru') {
  const id = db.createClaim({ contract_id: contractId });
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, email, '', 'sent', '', '', { dispatched: true, sentAt: '2026-12-14 10:00:00' });
  return id;
}

// ---------- архив «Отправленные» ----------
test('архив: предпросмотр, формирование файлов и повторное подтверждение не возвращают отправленную претензию в работу', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const id = sentClaim(db, one(db));
  db.markPreviewed(id);
  assert.equal(db.getClaim(id).status, 'sent');
  db.setClaimFiles(id, '/x.docx', '/x.pdf');
  assert.equal(db.getClaim(id).status, 'sent');
  assert.throws(() => db.approveClaim(id), /уже отправлена/);
  assert.equal(db.getClaim(id).status, 'sent');
  assert.equal(db.listClaims({}).filter((c) => c.status === 'sent').length, 1);
});

test('архив: претензии, ошибочно вернувшиеся в работу, восстанавливаются при открытии базы', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const id = sentClaim(db, one(db));
  db.db.prepare("UPDATE claims SET status='previewed' WHERE id=?").run(id);   // как делала версия 1.8.0
  assert.equal(db.healSentClaims(), 1);
  assert.equal(db.getClaim(id).status, 'sent');
  // недоставленное письмо в архив не возвращается
  db.applyDeliveryNotice({ claimRef: db.getClaim(id).claim_ref, kind: 'bounced', subject: 'Undeliverable', receivedAt: '2026-12-14 10:00:20', details: 'user unknown' });
  assert.equal(db.getClaim(id).status, 'approved');
  assert.equal(db.healSentClaims(), 0);
});

// ---------- доставка ----------
test('доставка: отчёт о недоставке, пришедший за секунды до записи отправки, применяется', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const id = sentClaim(db, one(db));
  const ref = db.getClaim(id).claim_ref;
  // Send() был в 10:00:00, отчёт получен в 10:00:04, а запись об отправке создана позже
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'bounced', subject: 'Undeliverable: x', receivedAt: '2026-12-14 10:00:04', details: '550 no user' }), 'applied');
  assert.equal(db.getClaim(id).status, 'approved');
});

test('доставка: отчёт, пришедший задолго до отправки (по прежней отправке), не применяется', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const id = sentClaim(db, one(db));
  const ref = db.getClaim(id).claim_ref;
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'bounced', subject: 'Undeliverable', receivedAt: '2026-12-14 09:40:00', details: '' }), 'unknown');
  assert.equal(db.getClaim(id).status, 'sent');
});

test('доставка: повторный отчёт без даты не дублируется; подтверждение доставки применяется', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const id = sentClaim(db, one(db)); const ref = db.getClaim(id).claim_ref;
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'delivered', subject: 'Delivered: x', receivedAt: '', details: '' }), 'applied');
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'delivered', subject: 'Delivered: x', receivedAt: '', details: '' }), 'duplicate');
  assert.equal(db.db.prepare('SELECT status FROM sends').get().status, 'delivered');
  assert.equal(db.getClaim(id).status, 'sent');
});

// ---------- подписант ----------
test('подписант: смена сбрасывает подтверждение и документы; у отправленной — запрещена', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const sup = db.db.prepare('SELECT id FROM suppliers').get().id;
  const s1 = db.saveSignatory({ supplier_id: sup, full_name: 'Иванов', is_default: true });
  const s2 = db.saveSignatory({ supplier_id: sup, full_name: 'Петров' });
  const id = db.createClaim({ contract_id: one(db) });
  db.markPreviewed(id); db.approveClaim(id); db.setClaimFiles(id, '/x.docx', '/x.pdf');
  assert.equal(db.setClaimSignatory(id, s1), true);
  const c = db.getClaim(id);
  assert.equal(c.status, 'draft'); assert.equal(c.document_pdf, ''); assert.equal(c.approved_at, null);
  assert.equal(db.setClaimSignatory(id, s1), false, 'тот же подписант — без изменений');
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, 'a@a.ru', '', 'sent', '', '', { dispatched: true });
  assert.throws(() => db.setClaimSignatory(id, s2), /нельзя/);
  assert.equal(db.getClaim(id).signatory_id, s1);
});

// ---------- суммы и номера ----------
test('претензия с вручную заданными пенями не копирует строки услуг (таблица совпадает с итогом)', () => {
  const db = mk();
  db.applyPlan(buildPlan([{ name: 'Л', rows: [['Название организации', 'Номер договора', 'КП', 'Поставщик', 'Услуга', 'Период', 'Сумма долга', 'Пени'],
    ['ООО А', 'Д-1', '1', 'ГБУ А', 'Отопление', '01.01.2026', 1000, 100], ['ООО А', 'Д-1', '1', 'ГБУ А', 'Вода', '01.02.2026', 500, 50]] }]), 't');
  const id = db.createClaim({ contract_id: one(db), penalty: 999 });
  const c = db.getClaim(id);
  assert.equal(c.total, 2499);
  assert.equal(db.claimLines(id).length, 0);
  const id2 = db.createClaim({ contract_id: one(db) });
  assert.equal(db.claimLines(id2).length, 2);
});

test('номер претензии уникален (создание и правка)', () => {
  const db = mk(); load(db, [['ООО А', 'Д-1', '1', 'ГБУ А', '', 1000, 10]]);
  const a = db.createClaim({ contract_id: one(db), claim_ref: '77' });
  assert.throws(() => db.createClaim({ contract_id: one(db), claim_ref: '77' }), /уже используется/);
  const b = db.createClaim({ contract_id: one(db), claim_ref: '78' });
  assert.throws(() => db.updateClaim({ id: b, debt: 1, penalty: 0, claim_ref: '77' }), /уже используется/);
  db.updateClaim({ id: a, debt: 1, penalty: 0, claim_ref: '77' });   // свой номер можно оставить
});

// ---------- импорт ----------
test('импорт: один договор в строках с ИНН и без ИНН суммируется, а не затирается', () => {
  const db = mk();
  load(db, [['ООО Ромашка', 'Д-1', '100', 'ГБУ А', '7701234567', 1000, 10], ['ООО Ромашка', 'Д-1', '100', 'ГБУ А', '', 500, 5]]);
  const r = db.db.prepare('SELECT count(*) n, sum(debt) d, sum(penalty) p FROM contracts').get();
  assert.deepEqual([r.n, r.d, r.p], [1, 1500, 15]);
  const c = db.db.prepare('SELECT inn FROM consumers').all();
  assert.deepEqual(c.map((x) => x.inn), ['7701234567']);
});

test('импорт: потребитель в плане определяется так же, как в базе — по имени', () => {
  const plan = buildPlan([{ name: 'Л', rows: [HEAD, ['ИП Иванов', 'Д-1', '1', 'ГБУ А', '111', 100, 0], ['ИП Иванов', 'Д-2', '2', 'ГБУ А', '222', 200, 0]] }]);
  assert.equal(plan.consumers.length, 1);
  const db = mk(); db.applyPlan(plan, 't');
  assert.equal(db.db.prepare('SELECT count(*) n FROM consumers').get().n, 1);
  assert.equal(db.db.prepare('SELECT sum(debt) d FROM contracts').get().d, 300);
});

// ---------- слияние и перенос договоров ----------
test('слияние потребителей: претензии конфликтующего договора не теряются, адреса объединяются', () => {
  const db = mk();
  const s = db.saveSupplier({ name: 'ГБУ А' });
  const a = db.saveConsumer({ full_name: 'ООО А', email: 'a@a.ru' });
  const b = db.saveConsumer({ full_name: 'ООО А (дубль)', email: 'b@b.ru' });
  const ca = db.saveContract({ consumer_id: a, supplier_id: s, contract_number: 'Д-1', kp_number: '1' });
  const cb = db.saveContract({ consumer_id: b, supplier_id: s, contract_number: 'Д-1', kp_number: '1' });
  db.db.prepare('UPDATE contracts SET debt=100 WHERE id IN (?,?)').run(ca, cb);
  const cl = sentClaim(db, cb, 'b@b.ru');
  db.mergeConsumers(a, [b]);
  const claim = db.getClaim(cl);
  assert.ok(claim, 'отправленная претензия сохранилась');
  assert.equal(claim.status, 'sent');
  assert.equal(claim.contract_id, ca);
  assert.equal(db.db.prepare('SELECT count(*) n FROM sends').get().n, 1);
  assert.equal(db.db.prepare('SELECT count(*) n FROM contracts').get().n, 1);
  assert.deepEqual(db.getConsumer(a).email.split('; ').sort(), ['a@a.ru', 'b@b.ru']);
});

test('удаление поставщика с переносом договоров: отправленные претензии переезжают, а не удаляются', () => {
  const db = mk();
  const sa = db.saveSupplier({ name: 'ГБУ А' }), sb = db.saveSupplier({ name: 'ГБУ Б' });
  const c = db.saveConsumer({ full_name: 'ООО X', email: 'x@x.ru' });
  const k1 = db.saveContract({ consumer_id: c, supplier_id: sa, contract_number: 'Д-1', kp_number: '1' });
  const k2 = db.saveContract({ consumer_id: c, supplier_id: sb, contract_number: 'Д-1', kp_number: '1' });
  db.db.prepare('UPDATE contracts SET debt=500 WHERE id=?').run(k1);
  const cl = sentClaim(db, k1, 'x@x.ru');
  db.deleteSupplier(sa, { mode: 'reassign', targetId: sb });
  assert.equal(db.getClaim(cl).contract_id, k2);
  assert.equal(db.db.prepare('SELECT debt FROM contracts WHERE id=?').get(k2).debt, 500);
  assert.equal(db.db.prepare("SELECT count(*) n FROM suppliers WHERE id=?").get(sa).n, 0);
});

// ---------- районы и сортировка ----------
test('районы: регистр кириллицы не позволяет закрепить район за двумя поставщиками', () => {
  const db = mk();
  db.saveSupplier({ name: 'ГБУ А', districts: ['Куркино'] });
  assert.throws(() => db.saveSupplier({ name: 'ГБУ Б', districts: ['куркино'] }), /уже закреплён/);
  assert.throws(() => db.saveSupplier({ name: 'ГБУ В', districts: ['Ёлкино', 'елкино'] }), /уже закреплён/);
});

test('сортировка потребителей не зависит от регистра кириллицы', () => {
  const db = mk();
  for (const n of ['ООО Ромашка', 'абрамов Иван', 'Борисов', 'ип Сидоров', 'Васильев']) db.saveConsumer({ full_name: n });
  assert.deepEqual(db.listConsumers('').map((x) => x.full_name), ['абрамов Иван', 'Борисов', 'Васильев', 'ип Сидоров', 'ООО Ромашка']);
});
