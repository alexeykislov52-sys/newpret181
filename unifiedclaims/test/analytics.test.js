'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');

const SUP = 'ГБУ «Жилищник района Куркино»';
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 19).replace('T', ' ');
const plan = () => buildPlan([{ name: 'Sheet1', rows }], { defaultSupplier: SUP });

function setup() {
  const db = new AppDatabase(':memory:');
  db.applyPlan(plan(), 'old.xlsx');
  const b1 = db.analyticsBatches()[0].id;
  db.db.prepare('UPDATE import_batches SET imported_at=? WHERE id=?').run(ago(60), b1);
  return { db, b1 };
}
// вторая «выгрузка»: правим долги напрямую и снимаем снимок
function batch2(db, mutate, daysAgo = 20) {
  mutate();
  const id = Number(db.db.prepare('INSERT INTO import_batches(file_name,imported_at) VALUES(?,?)').run('new.xlsx', ago(daysAgo)).lastInsertRowid);
  db.takeSnapshot(id);
  return id;
}
const debtors = (db) => db.listAllContracts().filter((c) => c.debt + c.penalty > 0);

test('импорт сохраняет снимок долга по всем договорам', () => {
  const { db, b1 } = setup();
  const b = db.analyticsBatches();
  assert.equal(b.length, 1);
  assert.equal(b[0].contracts, db.listAllContracts().length);
  assert.equal(b[0].total, Math.round(db.dashboard().debtTotal * 100 + db.dashboard().penaltyTotal * 100) / 100);
  assert.ok(b1);
});

test('сравнение: нужны две выгрузки', () => {
  const { db } = setup();
  const r = db.analyticsCompare({});
  assert.equal(r.ok, false); assert.equal(r.reason, 'need-two');
});

test('сравнение выгрузок: погасили, выросло, снизилось, новые, без изменений', () => {
  const { db, b1 } = setup();
  const d = debtors(db);
  assert.ok(d.length >= 4);
  const [repaid, grew, fell, same] = d;
  const zeroNew = db.listAllContracts().find((c) => c.debt + c.penalty === 0);
  const b2 = batch2(db, () => {
    db.db.prepare('UPDATE contracts SET debt=0,penalty=0 WHERE id=?').run(repaid.id);
    db.db.prepare('UPDATE contracts SET debt=debt+100 WHERE id=?').run(grew.id);
    db.db.prepare('UPDATE contracts SET debt=debt/2 WHERE id=?').run(fell.id);
    if (zeroNew) db.db.prepare('UPDATE contracts SET debt=500 WHERE id=?').run(zeroNew.id);
  });
  const r = db.analyticsCompare({ fromBatch: b1, toBatch: b2 });
  assert.equal(r.ok, true);
  const by = (id) => r.rows.find((x) => x.consumer_name === db.listAllContracts().find((c) => c.id === id).consumer_name);
  assert.equal(by(repaid.id).status, 'repaid');
  assert.equal(by(grew.id).status, 'grew'); assert.equal(by(grew.id).delta_debt, 100);
  assert.equal(by(fell.id).status, 'fell');
  assert.equal(by(same.id).status, 'same'); assert.equal(by(same.id).delta_total, 0);
  if (zeroNew) assert.equal(by(zeroNew.id).status, 'new');
  const c = r.summary.counts;
  assert.ok(c.repaid >= 1 && c.grew >= 1 && c.fell >= 1 && c.same >= 1);
  assert.equal(r.summary.delta.total, Math.round((r.summary.to.total - r.summary.from.total) * 100) / 100);
  // по умолчанию сравниваются две последние выгрузки
  assert.equal(db.analyticsCompare({}).to.id, b2);
  // фильтры: статус, поиск, порог
  assert.ok(db.analyticsCompare({ fromBatch: b1, toBatch: b2, status: ['grew'] }).rows.every((x) => x.status === 'grew'));
  assert.equal(db.analyticsCompare({ fromBatch: b1, toBatch: b2, search: by(grew.id).consumer_name.slice(0, 8) }).rows.some((x) => x.status === 'grew'), true);
  assert.ok(db.analyticsCompare({ fromBatch: b1, toBatch: b2, minDelta: 100 }).rows.every((x) => Math.abs(x.delta_total) >= 100));
  assert.ok(r.byAo.length >= 1);
});

test('фильтры по АО и поставщику', () => {
  const { db, b1 } = setup();
  const sup = db.listSuppliers()[0];
  db.saveSupplier({ ...db.getSupplier(sup.id), ao: 'ЗАО' });
  const b2 = batch2(db, () => db.db.prepare('UPDATE contracts SET debt=debt+10 WHERE debt>0').run());
  // снимок b1 сделан до присвоения АО, у b2 АО уже есть → фильтр по АО видит только новую выгрузку
  const r = db.analyticsCompare({ fromBatch: b1, toBatch: b2, ao: 'ЗАО' });
  assert.ok(r.summary.counts.new > 0);
  const none = db.analyticsCompare({ fromBatch: b1, toBatch: b2, supplierId: 999999 });
  assert.equal(none.rows.length, 0);
});

test('динамика: точки по выгрузкам, изменение к предыдущей, ряды по АО', () => {
  const { db } = setup();
  batch2(db, () => db.db.prepare('UPDATE contracts SET debt=debt+50 WHERE debt>0').run(), 20);
  batch2(db, () => db.db.prepare('UPDATE contracts SET debt=0,penalty=0').run(), 5);
  const t = db.analyticsTrend({});
  assert.equal(t.points.length, 3);
  assert.equal(t.points[0].delta_total, null);
  assert.ok(t.points[1].delta_total > 0);
  assert.equal(t.points[2].total, 0); assert.equal(t.points[2].debtors, 0);
  assert.deepEqual(t.aos, ['Без АО']);
  assert.equal(t.aoSeries['Без АО'].length, 3);
  assert.equal(db.analyticsTrend({ dateFrom: ago(10).slice(0, 10) }).points.length, 1);
});

test('эффект претензий: до отправки и после срока, исходы и сводка', () => {
  const { db } = setup();
  const [p, q, r, z] = debtors(db);
  const ids = db.createClaimsBulk([p, q, r, z].map((c) => c.id)).created;
  db.approveClaimsBulk(ids);
  for (const id of ids) db.recordSend(id, 'a@b.ru', '', 'sent');
  db.db.prepare('UPDATE sends SET created_at=?').run(ago(50));          // отправлено 50 дней назад (после выгрузки 60 дней назад)
  batch2(db, () => {
    db.db.prepare('UPDATE contracts SET debt=0,penalty=0 WHERE id=?').run(p.id);        // погасил
    db.db.prepare('UPDATE contracts SET debt=debt/2,penalty=penalty/2 WHERE id=?').run(q.id); // частично
    db.db.prepare('UPDATE contracts SET debt=debt+1 WHERE id=?').run(z.id);             // вырос
  }, 10);                                                                // выгрузка 10 дней назад: после срока 30 дней
  const e = db.analyticsEffect({ windowDays: 30 });
  assert.equal(e.rows.length, 4);
  const o = (c) => e.rows.find((x) => x.consumer_name === c.consumer_name && x.contract === `${c.contract_number || '—'} / ${c.kp_number || '—'}`).outcome;
  assert.equal(o(p), 'paid'); assert.equal(o(q), 'partial'); assert.equal(o(r), 'none'); assert.equal(o(z), 'grew');
  assert.equal(e.summary.counts.paid, 1);
  assert.ok(e.summary.recovered > 0 && e.summary.rate > 0);
  // срок 90 дней: выгрузки после него ещё нет → ожидание
  assert.equal(db.analyticsEffect({ windowDays: 90 }).summary.counts.pending, 4);
  assert.equal(db.analyticsEffect({ windowDays: 30, outcome: 'paid' }).rows.length, 1);
  assert.ok(e.summary.byAo.length >= 1 && e.summary.bySupplier.length >= 1);
});

test('снимки старше года удаляются, свежие остаются', () => {
  const { db, b1 } = setup();
  db.db.prepare('UPDATE import_batches SET imported_at=? WHERE id=?').run(ago(400), b1);
  const b2 = batch2(db, () => {}, 1);
  const ids = db.analyticsBatches().map((b) => b.id);
  assert.deepEqual(ids, [b2]);
});

test('база без снимков получает точку отсчёта при открытии', () => {
  const { db, b1 } = setup();
  db.db.prepare('DELETE FROM contract_snapshots').run();
  assert.equal(db.analyticsBatches().length, 0);
  assert.equal(db.ensureBaselineSnapshot(), true);
  assert.equal(db.analyticsBatches()[0].id, b1);
  assert.equal(db.ensureBaselineSnapshot(), false);
});
