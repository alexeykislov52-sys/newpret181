'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');

function loaded() {
  const db = new AppDatabase(':memory:');
  const plan = buildPlan([{ name: 'Sheet1', rows }], { defaultSupplier: 'ГБУ «Жилищник района Куркино»' });
  db.applyPlan(plan, 'file.xlsx');
  return { db, plan };
}

test('импорт идемпотентен, предпросмотр не пишет в базу', () => {
  const db = new AppDatabase(':memory:');
  const plan = buildPlan([{ name: 'Sheet1', rows }], { defaultSupplier: 'ГБУ К' });
  const d = db.diffPlan(plan);
  assert.equal(db.dashboard().consumers, 0);
  assert.equal(d.consumersNew, 19);
  const r1 = db.applyPlan(plan, 'f'); const r2 = db.applyPlan(plan, 'f');
  assert.equal(r1.contractsNew, 25); assert.equal(r2.contractsNew, 0); assert.equal(r2.contractsUpdated, 25);
  assert.equal(db.dashboard().consumers, 19);
});

test('удаление и редактирование потребителей', () => {
  const { db } = loaded();
  const c = db.listConsumers('Кузнецов')[0];
  db.saveConsumer({ id: c.id, full_name: c.full_name, email: 'k@example.org; x@example.org' });
  assert.equal(db.getConsumer(c.id).email, 'k@example.org; x@example.org');
  assert.throws(() => db.saveConsumer({ id: c.id, full_name: c.full_name, email: 'не-почта' }), /email/i);
  db.deleteConsumer(c.id);
  assert.equal(db.getConsumer(c.id), null);
  assert.equal(db.dashboard().consumers, 18);
});

test('удаление поставщика: блок, перенос, каскад', () => {
  const { db } = loaded();
  const s1 = db.listSuppliers()[0];
  assert.throws(() => db.deleteSupplier(s1.id), /договоров/);
  const s2 = db.saveSupplier({ name: 'ГБУ Другой' });
  db.deleteSupplier(s1.id, { mode: 'reassign', targetId: s2 });
  assert.equal(db.listSuppliers().length, 1);
  assert.equal(db.supplierUsage(s2).contracts, 25);
  db.deleteSupplier(s2, { mode: 'cascade' });
  assert.equal(db.dashboard().contracts, 0);
});

test('редактирование поставщика и дубль названия', () => {
  const db = new AppDatabase(':memory:');
  const a = db.saveSupplier({ name: 'А', inn: '1' }); db.saveSupplier({ name: 'Б' });
  db.saveSupplier({ id: a, name: 'А2', inn: '2', districts: ['Куркино'] });
  assert.equal(db.getSupplier(a).inn, '2'); assert.deepEqual(db.getSupplier(a).districts, ['Куркино']);
  assert.throws(() => db.saveSupplier({ name: 'б' }), /уже есть/);
});

test('претензии: массовое создание, строки услуг, защита от дублей, отправленные', () => {
  const { db } = loaded();
  const ids = db.listAllContracts().map((c) => c.id);
  const r = db.createClaimsBulk(ids);
  assert.ok(r.created.length > 0);
  assert.equal(db.createClaimsBulk(ids).created.length, 0);
  const id = r.created[0];
  assert.ok(db.claimLines(id).length > 0);
  assert.equal(db.getClaim(id).total, Math.round((db.getClaim(id).debt + db.getClaim(id).penalty) * 100) / 100);
  db.markPreviewed(id); db.approveClaim(id); db.recordSend(id, 'a@b.ru', 'e');
  assert.throws(() => db.deleteClaims([id]), /отправленн/);
  assert.throws(() => db.updateClaim({ id, debt: 1, penalty: 1 }), /Отправленную/);
  db.deleteClaims([id], { force: true });
});

test('редактирование претензии сбрасывает подтверждение', () => {
  const { db } = loaded();
  const id = db.createClaimsBulk([db.listAllContracts()[0].id]).created[0];
  db.markPreviewed(id); db.approveClaim(id);
  db.updateClaim({ id, debt: 10, penalty: 1, period: 'x', claim_ref: '77' });
  assert.equal(db.getClaim(id).status, 'draft'); assert.equal(db.getClaim(id).approved_at, null);
});

test('откат загрузки удаляет только созданное ею', () => {
  const db = new AppDatabase(':memory:');
  const s = db.saveSupplier({ name: 'ГБУ К' }); const c = db.saveConsumer({ full_name: 'Мой старый потребитель' });
  db.saveContract({ consumer_id: c, supplier_id: s, contract_number: '1' });
  const b = db.applyPlan(buildPlan([{ name: 'S', rows }], { defaultSupplier: 'ГБУ К' }), 'f');
  assert.ok(db.dashboard().consumers > 1);
  db.rollbackBatch(b.id);
  assert.equal(db.dashboard().consumers, 1); assert.equal(db.dashboard().suppliers, 1);
  assert.throws(() => db.rollbackBatch(b.id), /уже отменена/);
});

test('слияние дублей переносит договоры и email', () => {
  const db = new AppDatabase(':memory:');
  const s = db.saveSupplier({ name: 'С' });
  const a = db.saveConsumer({ full_name: 'ООО Ромашка' }); const b = db.saveConsumer({ full_name: 'ООО «Ромашка»', email: 'r@ex.ru' });
  db.saveContract({ consumer_id: a, supplier_id: s, contract_number: '1' }); db.saveContract({ consumer_id: b, supplier_id: s, contract_number: '2' });
  db.mergeConsumers(a, [b]);
  assert.equal(db.listContracts(a).length, 2); assert.equal(db.getConsumer(a).email, 'r@ex.ru'); assert.equal(db.getConsumer(b), null);
});

test('выбор бланка: поставщик → по умолчанию', () => {
  const db = new AppDatabase(':memory:');
  const t1 = db.addTemplate('Основной', '/a.docx'); const t2 = db.addTemplate('Особый', '/b.docx');
  const s = db.saveSupplier({ name: 'С' });
  assert.equal(db.resolveTemplate(s).id, t1);
  db.saveSupplier({ id: s, name: 'С', template_id: t2 });
  assert.equal(db.resolveTemplate(s).id, t2);
  db.deleteTemplate(t2); assert.equal(db.resolveTemplate(s).id, t1);
});

test('поиск не зависит от регистра кириллицы', () => {
  const { db } = loaded();
  assert.equal(db.listConsumers('кузнецов').length, 1);
  assert.equal(db.listConsumers('КУЗНЕЦОВ').length, 1);
  assert.equal(db.listSuppliers('жилищник').length, 1);
});

test('бланк поставщика: привязка, замена и удаление осиротевшего бланка', () => {
  const db = new AppDatabase(':memory:');
  const def = db.addTemplate('Общий', '/def.docx');
  const s = db.saveSupplier({ name: 'ГБУ А' }); const s2 = db.saveSupplier({ name: 'ГБУ Б' });
  const t1 = db.addTemplate('А — бланк', '/a1.docx');
  assert.equal(db.setSupplierTemplate(s, t1), null);
  assert.equal(db.resolveTemplate(s).id, t1); assert.equal(db.resolveTemplate(s2).id, def);
  assert.equal(db.listSuppliers().find((x) => x.id === s).template_name, 'А — бланк');
  const t2 = db.addTemplate('А — бланк', '/a2.docx');
  assert.equal(db.setSupplierTemplate(s, t2).id, t1);          // старый стал ненужным
  db.setSupplierTemplate(s2, t2);
  assert.equal(db.setSupplierTemplate(s, null), null);          // t2 ещё нужен второму поставщику
  assert.equal(db.setSupplierTemplate(s2, def).id, t2);         // последний пользователь ушёл — бланк освобождён
  assert.equal(db.resolveTemplate(s2).id, def);
});

test('массовое удаление поставщиков: только пустые / перенос / каскад', () => {
  const mk = () => { const db = new AppDatabase(':memory:'); db.applyPlan(buildPlan([{ name: 'S', rows }], { defaultSupplier: 'ГБУ К' }), 'f'); ['Пустой 1', 'Пустой 2'].forEach((n) => db.saveSupplier({ name: n })); return db; };
  let db = mk(); let ids = db.listSuppliers().map((s) => s.id);
  assert.deepEqual(db.deleteSuppliers(ids, { mode: 'unused' }), { deleted: 2, skipped: 1 });
  assert.equal(db.listSuppliers().length, 1);
  db = mk(); const target = db.saveSupplier({ name: 'Целевой' });
  ids = db.listSuppliers().filter((s) => s.id !== target).map((s) => s.id);
  assert.throws(() => db.deleteSuppliers([target], { mode: 'reassign', targetId: target }), /среди удаляемых/);
  db.deleteSuppliers(ids, { mode: 'reassign', targetId: target });
  assert.equal(db.supplierUsage(target).contracts, 25); assert.equal(db.listSuppliers().length, 1);
  db.deleteSuppliers([target], { mode: 'cascade' }); assert.equal(db.dashboard().contracts, 0);
});
