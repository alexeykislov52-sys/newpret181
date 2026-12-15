'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const { renderMailBody, DEFAULT_MAIL_BODY } = require('../src/core/mailText');
const rows = require('./fixtures/kurkino-sheet1.json');

const SUP = 'ГБУ «Жилищник района Куркино»';
const plan = (data) => buildPlan([{ name: 'Sheet1', rows: data }], { defaultSupplier: SUP });
const NAME_COL = rows[0].indexOf('Название организации');

test('поставщик: текст письма и почта отправки сохраняются, адрес проверяется', () => {
  const db = new AppDatabase(':memory:');
  const id = db.saveSupplier({ name: 'ГБУ А', outlook_account: 'claims@gbu.ru', mail_body: 'Добрый день, {consumer_name}!' });
  const s = db.getSupplier(id);
  assert.equal(s.outlook_account, 'claims@gbu.ru');
  assert.equal(s.mail_body, 'Добрый день, {consumer_name}!');
  db.saveSupplier({ id, name: 'ГБУ А', outlook_account: '', mail_body: '' });
  assert.equal(db.getSupplier(id).outlook_account, '');
  assert.throws(() => db.saveSupplier({ id, name: 'ГБУ А', outlook_account: 'не почта' }), /Почта для отправки/);
  assert.throws(() => db.saveSupplier({ id, name: 'ГБУ А', outlook_account: 'a@b.ru; c@d.ru' }), /Почта для отправки/);
});

test('претензия получает текст письма и почту поставщика', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const sup = db.listSuppliers()[0];
  db.saveSupplier({ ...sup, outlook_account: 'out@gbu.ru', mail_body: 'Текст {total}' });
  const id = db.createClaimsBulk([db.listAllContracts()[0].id]).created[0];
  const c = db.getClaim(id);
  assert.equal(c.supplier_outlook_account, 'out@gbu.ru');
  assert.equal(c.supplier_mail_body, 'Текст {total}');
});

test('текст письма: подстановка полей, стандартный текст, неизвестные поля не теряются', () => {
  const claim = { id: 5, claim_ref: '12', consumer_name: 'ООО Ромашка', supplier_name: 'ГБУ', contract_number: 'Д-1', kp_number: '77', debt: 1000, penalty: 50.5, total: 1050.5 };
  const t = renderMailBody('Договор {contract_number}, КП {kp_number}, итого {total} — {опечатка}', claim);
  assert.match(t, /Договор Д-1, КП 77, итого 1\s?050,50/);
  assert.match(t, /\{опечатка\}/);
  assert.equal(renderMailBody('', claim), renderMailBody(DEFAULT_MAIL_BODY, claim));
  assert.match(renderMailBody(null, claim), /Д-1/);
});

test('новый реестр без потребителя: его долг и пени обнуляются, остальные сохраняются', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'old.xlsx');
  const before = db.listConsumers({});
  assert.equal(before.length, 19);
  const victim = before.find((c) => c.debt + c.penalty > 0);
  const victimName = victim.full_name;
  const second = [rows[0], ...rows.slice(1).filter((r) => String(r[NAME_COL]).trim() !== victimName)];
  const p2 = plan(second);
  const d = db.diffPlan(p2);
  assert.equal(d.zeroed.consumers, 1);
  assert.ok(d.zeroed.contracts >= 1);
  const res = db.applyPlan(p2, 'new.xlsx');
  assert.equal(res.zeroedConsumers, 1);
  const after = db.listConsumers({}).find((c) => c.id === victim.id);
  assert.ok(after, 'карточка потребителя не удаляется');
  assert.equal(after.debt, 0); assert.equal(after.penalty, 0);
  for (const ct of db.listContracts(victim.id)) assert.equal(db.debtLines(ct.id).length, 0);
  const others = db.listConsumers({}).filter((c) => c.id !== victim.id);
  assert.ok(others.some((c) => c.debt + c.penalty > 0), 'долги остальных остались');
  // повторная загрузка того же файла больше ничего не обнуляет
  assert.equal(db.applyPlan(p2, 'again.xlsx').zeroedContracts, 0);
});

test('обнуление не трогает поставщиков, которых нет в новом реестре', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'a.xlsx');
  // другой поставщик со своим должником
  const other = buildPlan([{ name: 'Sheet1', rows: [rows[0], rows[1]] }], { defaultSupplier: 'ГБУ Другой' });
  db.applyPlan(other, 'b.xlsx');
  const otherSup = db.listSuppliers().find((s) => s.name === 'ГБУ Другой');
  const debtOther = db.listAllContracts().filter((c) => c.supplier_id === otherSup.id).reduce((a, c) => a + c.debt + c.penalty, 0);
  assert.ok(debtOther > 0);
  // новый реестр только по Куркино, но без части потребителей
  const sub = [rows[0], ...rows.slice(1, 20)];
  db.applyPlan(plan(sub), 'c.xlsx');
  const still = db.listAllContracts().filter((c) => c.supplier_id === otherSup.id).reduce((a, c) => a + c.debt + c.penalty, 0);
  assert.equal(still, debtOther);
});

test('отправка: дата у потребителя, отправитель, счётчик, статус в списке претензий', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const ct = db.listAllContracts().find((c) => c.debt + c.penalty > 0);
  const id = db.createClaimsBulk([ct.id]).created[0];
  assert.equal(db.sentCount(), 0);
  assert.equal(db.listConsumers({}).find((c) => c.id === ct.consumer_id).last_sent_at, null);
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, 'x@y.ru', '', 'sent', '', 'out@gbu.ru');
  assert.equal(db.sentCount(), 1);
  assert.match(db.listConsumers({}).find((c) => c.id === ct.consumer_id).last_sent_at, /^\d{4}-\d{2}-\d{2}/);
  const cl = db.listClaims({}).find((c) => c.id === id);
  assert.equal(cl.status, 'sent'); assert.ok(cl.sent_at);
  assert.equal(db.listSends()[0].sender, 'out@gbu.ru');
  assert.throws(() => db.recordSend(id, 'x@y.ru', ''), /подтверждения|отправлял/);
});

test('отправка в очереди Outlook тоже считается и блокирует повтор', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const id = db.createClaimsBulk([db.listAllContracts().find((c) => c.debt > 0).id]).created[0];
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, 'x@y.ru', '', 'queued', 'в Исходящих');
  assert.equal(db.sentCount(), 1);
  assert.equal(db.getClaim(id).status, 'sent');
});

test('массовое подтверждение: без просмотра, отправленные и уже подтверждённые пропускаются', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const ids = db.createClaimsBulk(db.listAllContracts().filter((c) => c.debt > 0).map((c) => c.id)).created;
  assert.ok(ids.length >= 3);
  db.markPreviewed(ids[0]); db.approveClaim(ids[0]); db.recordSend(ids[0], 'a@b.ru', '');
  const r = db.approveClaimsBulk(ids);
  assert.equal(r.approved.length, ids.length - 1);
  assert.equal(r.skipped, 1);
  for (const id of r.approved) { const c = db.getClaim(id); assert.equal(c.status, 'approved'); assert.ok(c.previewed_at && c.approved_at); }
  assert.equal(db.getClaim(ids[0]).status, 'sent');
  assert.equal(db.approveClaimsBulk(ids).approved.length, 0);
});

test('способ отправки поставщика: auto по умолчанию, значения проверяются, попадают в претензию', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const sup = db.listSuppliers()[0];
  assert.equal(db.getSupplier(sup.id).outlook_mode, 'auto');
  db.saveSupplier({ ...db.getSupplier(sup.id), outlook_mode: 'shared', outlook_account: 'shared@gbu.ru' });
  assert.equal(db.getSupplier(sup.id).outlook_mode, 'shared');
  db.saveSupplier({ ...db.getSupplier(sup.id), outlook_mode: 'что-то' });
  assert.equal(db.getSupplier(sup.id).outlook_mode, 'auto');
  db.saveSupplier({ ...db.getSupplier(sup.id), outlook_mode: 'account', outlook_account: 'a@gbu.ru' });
  const id = db.createClaimsBulk([db.listAllContracts()[0].id]).created[0];
  assert.equal(db.getClaim(id).supplier_outlook_mode, 'account');
});

test('АО: разбивка поставщиков и потребителей, фильтры потребителей по АО и району', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'a.xlsx');
  db.applyPlan(buildPlan([{ name: 'Sheet1', rows: [rows[0], rows[1]] }], { defaultSupplier: 'ГБУ Другой' }), 'b.xlsx');
  const [s1, s2] = [db.listSuppliers().find((s) => s.name === SUP), db.listSuppliers().find((s) => s.name === 'ГБУ Другой')];
  db.saveSupplier({ ...db.getSupplier(s1.id), ao: 'ЗАО', districts: ['Куркино'] });
  const stats = db.aoStats();
  assert.deepEqual(stats.map((r) => r.ao), ['ЗАО', '']);          // «Без АО» всегда последним
  assert.equal(stats[0].suppliers, 1);
  assert.deepEqual(stats[0].districts, ['Куркино']);
  const inZao = db.listConsumers({ ao: 'ЗАО' });
  assert.ok(inZao.length >= 1);
  assert.ok(inZao.every((c) => db.listContracts(c.id).some((k) => k.supplier_id === s1.id)));
  assert.equal(db.listConsumers({ ao: '__none__' }).every((c) => db.listContracts(c.id).some((k) => k.supplier_id === s2.id)), true);
  assert.equal(db.listConsumers({ ao: 'ЗАО', district: 'Куркино' }).length, inZao.length);
  assert.equal(db.listConsumers({ ao: 'ЗАО', district: 'Нет такого' }).length, 0);
  assert.equal(db.listConsumers({}).length >= inZao.length, true);
});

function sentClaim(db) {
  const id = db.createClaimsBulk([db.listAllContracts().find((c) => c.debt > 0).id]).created[0];
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, 'x@y.ru', '', 'sent', '', 'a@b.ru');
  return id;
}

test('уведомление о недоставке: письмо помечается, претензию можно отправить снова; дубль не применяется дважды', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const id = sentClaim(db);
  const ref = db.getClaim(id).claim_ref;
  const n = { claimRef: ref, kind: 'bounced', subject: `Undeliverable: Претензия ${ref} — ГБУ`, receivedAt: '2999-01-01 10:00:00', details: 'Адрес не существует' };
  assert.equal(db.applyDeliveryNotice(n), 'applied');
  assert.equal(db.getClaim(id).status, 'approved');
  assert.equal(db.listSends()[0].status, 'failed');
  assert.match(db.listSends()[0].error, /Адрес не существует/);
  assert.equal(db.applyDeliveryNotice(n), 'duplicate');
  assert.equal(db.sentCount(), 0);
  db.recordSend(id, 'x@y.ru', '', 'sent');            // повторная отправка после недоставки разрешена
  assert.equal(db.getClaim(id).status, 'sent');
  assert.equal(db.applyDeliveryNotice({ claimRef: 'нет-такой', kind: 'bounced', subject: 's', receivedAt: '2999-01-01 11:00:00' }), 'unknown');
});

test('старое уведомление не трогает более позднюю отправку; подтверждение доставки; очередь Outlook', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const id = sentClaim(db);
  const ref = db.getClaim(id).claim_ref;
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'bounced', subject: 's', receivedAt: '2000-01-01 00:00:00' }), 'unknown');
  assert.equal(db.getClaim(id).status, 'sent');
  assert.equal(db.markSendQueued(id), true);
  assert.equal(db.listSends()[0].status, 'queued');
  assert.equal(db.applyDeliveryNotice({ claimRef: ref, kind: 'delivered', subject: 'Delivered', receivedAt: '2999-01-01 12:00:00' }), 'applied');
  assert.equal(db.listSends()[0].status, 'delivered');
  assert.ok(db.noticeSince() === null || typeof db.noticeSince() === 'string');
});

test('сводка по направленным претензиям: количество, сумма, периоды, поставщики', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  assert.equal(db.dashboard().sent.count, 0);
  const cts = db.listAllContracts().filter((c) => c.debt > 0).slice(0, 3);
  const ids = db.createClaimsBulk(cts.map((c) => c.id)).created;
  db.approveClaimsBulk(ids);
  db.recordSend(ids[0], 'a@b.ru', '', 'sent');
  db.recordSend(ids[1], 'a@b.ru', '', 'queued');
  const sent = db.dashboard().sent;
  const expected = Math.round((db.getClaim(ids[0]).total + db.getClaim(ids[1]).total) * 100) / 100;
  assert.equal(sent.count, 2);
  assert.equal(sent.amount, expected);
  assert.equal(sent.queued, 1);
  assert.equal(sent.today.count, 2);
  assert.equal(sent.month.count, 2);
  assert.equal(sent.byDay.length, 30);
  assert.equal(sent.byDay[29].count, 2);
  assert.equal(sent.bySupplier[0].count, 2);
  assert.equal(db.markSendSent(ids[1]), true);
  assert.equal(db.dashboard().sent.queued, 0);
});

test('претензии: поиск по email, поставщик с АО и районами, статус последней отправки', () => {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(rows), 'f.xlsx');
  const sup = db.listSuppliers()[0];
  db.saveSupplier({ ...db.getSupplier(sup.id), ao: 'ЗАО', districts: ['Куркино', 'Митино'] });
  const ct = db.listAllContracts().find((c) => c.debt > 0);
  db.saveConsumer({ ...db.getConsumer(ct.consumer_id), email: 'unique.person@test.ru' });
  const [id] = db.createClaimsBulk([ct.id]).created;
  const found = db.listClaims({ search: 'unique.person' });
  assert.equal(found.length, 1);
  assert.equal(found[0].supplier_ao, 'ЗАО');
  assert.deepEqual(found[0].supplier_districts.split('|').sort(), ['Куркино', 'Митино']);
  assert.equal(found[0].send_status, null);
  db.markPreviewed(id); db.approveClaim(id); db.recordSend(id, 'x@y.ru', '', 'queued');
  assert.equal(db.listClaims({}).find((c) => c.id === id).send_status, 'queued');
});
