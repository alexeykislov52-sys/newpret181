'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const I = require('../src/core/insights');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');

const SUP = 'ГБУ «Жилищник района Куркино»';
const ago = (d) => new Date(Date.now() - d * 86400000).toISOString().slice(0, 19).replace('T', ' ');

// ---------- чистое ядро ----------
test('Парето/ABC: классы покрывают всю сумму, граничный должник остаётся в A', () => {
  const r = I.pareto([{ total: 800 }, { total: 100 }, { total: 60 }, { total: 30 }, { total: 10 }]);
  assert.equal(r.rows[0].cls, 'A');
  assert.equal(Math.round(r.classes.reduce((s, c) => s + c.share, 0) * 1000) / 1000, 1);
  assert.equal(r.rows.at(-1).cls, 'C');
  assert.equal(r.total, 1000);
});

test('концентрация: один должник = HHI 10000, равные доли = 10000/n', () => {
  assert.equal(I.concentration([500]).hhi, 10000);
  assert.equal(I.concentration([1, 1, 1, 1]).hhi, 2500);
  assert.ok(I.concentration([1, 1, 1, 1]).gini < 0.01);
  assert.ok(I.concentration([1000, 1, 1, 1]).gini > 0.6);
});

test('выбросы: находит аномальный рост, не трогает ровный ряд', () => {
  assert.deepEqual(I.outliers([10, 11, 9, 10, 12, 10, 500]), [6]);
  assert.deepEqual(I.outliers([10, 11, 9, 10, 12, 10, 11]), []);
  assert.deepEqual(I.outliers([1, 2, 3]), []);
});

test('прогноз: растущий ряд даёт рост, коридор расширяется, дата сдвигается на шаг', () => {
  const pts = [0, 1, 2, 3, 4, 5].map((i) => ({ date: `2026-0${i + 1}-01`, y: 1000 + i * 100 + (i % 2 ? 5 : -5) }));
  const f = I.forecast(pts, 3);
  assert.ok(f.ok); assert.equal(f.direction, 'up');
  assert.ok(f.forecast[2].y > f.forecast[0].y);
  assert.ok(f.forecast[2].hi - f.forecast[2].lo >= f.forecast[0].hi - f.forecast[0].lo);
  assert.ok(f.forecast[0].date > '2026-06-01');
  assert.equal(I.forecast([{ date: '2026-01-01', y: 1 }]).ok, false);
});

const F = (o) => ({ consumer_id: 1, consumer: 'A', supplier_id: 1, supplier: 'S', ao: 'ЗАО', district: '', service: 'Х', debt: 100, penalty: 10, total: 110, age_days: 100, age_title: '91–180 дн.', claim_state: 'none', has_email: true, delta: null, stage_title: '', assignee: '', ...o });
test('pivot: суммы строк = итог, столбцы, топ-N скрывает хвост, доля', () => {
  const facts = [F({ ao: 'А' }), F({ ao: 'А', consumer_id: 2, consumer: 'B', total: 90, debt: 80, penalty: 10 }), F({ ao: 'Б', consumer_id: 3, consumer: 'C', total: 50, claim_state: 'sent' })];
  const p = I.pivot(facts, { rows: 'ao', cols: 'claim_state', measure: 'total' });
  assert.equal(p.grand, 250);
  assert.equal(p.rows.reduce((s, r) => s + r.total, 0), 250);
  assert.equal(p.rows[0].key, 'А');
  assert.equal(p.rows.reduce((s, r) => s + r.cells.reduce((a, b) => a + b, 0), 0), 250);
  assert.equal(I.pivot(facts, { rows: 'consumer', measure: 'total', topN: 1 }).hiddenRows, 2);
  assert.equal(I.pivot(facts, { rows: 'ao', measure: 'debtors' }).grand, 3);
  assert.equal(I.pivot(facts, { rows: 'ao', measure: 'coverage' }).grand, 20);   // 50 из 250
});

test('правила действий: срок претензии, без Email, без дела', () => {
  const facts = [
    F({ consumer_id: 1, total: 500000, claim_state: 'sent', days_since_sent: 45, stage: 'claim_sent', case_id: 1 }),
    F({ consumer_id: 2, total: 9000, has_email: false, case_id: 2 }),
    F({ consumer_id: 3, total: 700, case_id: null }),
  ];
  const a = I.buildActions(facts, { claimDays: 30 });
  const ids = a.map((x) => x.id);
  assert.ok(ids.includes('expired_unpaid') && ids.includes('no_email') && ids.includes('no_case'));
  assert.equal(a.find((x) => x.id === 'expired_unpaid').count, 1);
  assert.equal(a[0].severity, 'high');
  assert.equal(a.find((x) => x.id === 'no_email').items[0].consumer_id, 2);
});

// ---------- БД ----------
function setup() {
  const db = new AppDatabase(':memory:');
  db.applyPlan(buildPlan([{ name: 'Sheet1', rows }], { defaultSupplier: SUP }), 'old.xlsx');
  const b1 = db.analyticsBatches()[0].id;
  db.db.prepare('UPDATE import_batches SET imported_at=? WHERE id=?').run(ago(60), b1);
  return { db, b1 };
}
function second(db, mutate, days = 20) {
  mutate();
  const id = Number(db.db.prepare('INSERT INTO import_batches(file_name,imported_at) VALUES(?,?)').run('new.xlsx', ago(days)).lastInsertRowid);
  db.takeSnapshot(id);
  return id;
}

test('таблица фактов: согласована с «Обзором» и содержит все связи', () => {
  const { db } = setup();
  const facts = db.insFacts();
  const dash = db.dashboard();
  assert.equal(Math.round(facts.reduce((s, x) => s + x.total, 0) * 100) / 100, Math.round((dash.debtTotal + dash.penaltyTotal) * 100) / 100);
  assert.ok(facts.length > 0);
  assert.ok(facts.every((x) => x.claim_state === 'none' && x.trend === 'na'));
  assert.ok(facts.every((x) => x.age_bucket && typeof x.age_days === 'number'));
});

test('обзор: воронка, aging, Парето сходятся с суммой долга', () => {
  const { db } = setup();
  const o = db.insightsOverview();
  assert.equal(o.kpi.debtors, o.funnel[0].count);
  assert.equal(Math.round(o.aging.reduce((s, b) => s + b.total, 0) * 100) / 100, o.kpi.total);
  assert.equal(o.pareto.total, o.kpi.total);
  assert.ok(o.concentration.hhi > 0);
});

test('поток: водопад сходится (было + изменения = стало), платежи и новые', () => {
  const { db } = setup();
  const list = db.listAllContracts().filter((c) => c.debt + c.penalty > 0);
  second(db, () => {
    db.db.prepare('UPDATE contracts SET debt=0,penalty=0 WHERE id=?').run(list[0].id);                 // погашен
    db.db.prepare('UPDATE contracts SET debt=debt+500 WHERE id=?').run(list[1].id);                    // вырос
  });
  const fl = db.insightsFlow();
  assert.ok(fl.ok && fl.check);
  assert.ok(fl.collected > 0 && fl.inflow >= 500);
  const cents = (x) => Math.round(x * 100);   // суммы дробные: сравниваем с точностью до копейки, а не побитово
  assert.equal(cents(fl.steps[0].value + fl.steps[1].value + fl.steps[2].value + fl.steps[3].value + fl.steps[4].value), cents(fl.steps[5].value));
  assert.ok(fl.topGrowers.length && fl.topPayers.length);
  assert.ok(fl.topGrowers[0].consumer_id);
});

test('факты видят динамику, претензию и дело CRM; действия и аномалии строятся', () => {
  const { db } = setup();
  const list = db.listAllContracts().filter((c) => c.debt + c.penalty > 0);
  const target = list[0];
  db.db.prepare('UPDATE consumers SET email=? WHERE id=?').run('a@b.ru', target.consumer_id);
  second(db, () => db.db.prepare('UPDATE contracts SET debt=debt+100000 WHERE id=?').run(target.id));
  const cl = db.createClaim({ contract_id: target.id, debt: 100, penalty: 0 });
  db.db.prepare("UPDATE claims SET status='sent' WHERE id=?").run(cl.id || cl);
  db.db.prepare("INSERT INTO sends(claim_id,recipient,status,created_at) VALUES(?,?,?,?)").run(cl.id || cl, 'a@b.ru', 'delivered', ago(40));
  db.crmSync();
  const x = db.insFacts().find((f) => f.contract_id === target.id);
  assert.equal(x.trend, 'grew'); assert.equal(x.delta, 100000);
  assert.equal(x.claim_state, 'delivered'); assert.ok(x.days_since_sent >= 39);
  assert.ok(x.case_id);
  const acts = db.insightsActions();
  assert.ok(acts.find((a) => a.id === 'expired_unpaid'));
  assert.ok(acts.find((a) => a.id === 'grew_after_claim'));
  const an = db.insightsAnomalies();
  assert.ok(an.count > 0);
  const piv = db.insightsPivot({}, { rows: 'claim_state', measure: 'total' });
  assert.ok(piv.rows.find((r) => r.key === 'Доставлена'));
  const d = db.insightsDrill({}, { rows: 'claim_state', rowKey: 'Доставлена' });
  assert.equal(d.count, 1);
});

test('прогноз и когорты не падают на малой истории и считают конвейер', () => {
  const { db } = setup();
  assert.equal(db.insightsForecast().ok, false);
  second(db, () => db.db.prepare('UPDATE contracts SET debt=debt*1.1').run(), 30);
  second(db, () => db.db.prepare('UPDATE contracts SET debt=debt*1.1').run(), 10);
  const f = db.insightsForecast({}, { horizon: 4 });
  assert.ok(f.ok); assert.equal(f.forecast.forecast.length, 4); assert.ok(f.pipeline);
  assert.ok(Array.isArray(db.insightsCohorts().rows));
});

test('рейтинги: поставщик, АО, ответственный, бланк', () => {
  const { db } = setup();
  db.crmSync();
  for (const by of ['supplier', 'ao', 'assignee', 'template']) { const r = db.insightsScorecard({}, by); assert.ok(Array.isArray(r.rows), by); }
  const s = db.insightsScorecard({}, 'supplier').rows[0];
  assert.ok(s.risk >= 0 && s.risk <= 100); assert.ok(s.id);
});

test('связи: глобальный поиск, карточка должника 360° и поставщика 360°', () => {
  const { db } = setup();
  db.crmSync();
  const c = db.listAllContracts().find((x) => x.debt + x.penalty > 0);
  const found = db.globalSearch(c.consumer_name.slice(0, 5));
  assert.ok(found.consumers.length);
  assert.equal(db.globalSearch('x').consumers.length, 0);
  const p = db.consumer360(c.consumer_id);
  assert.equal(p.consumer.id, c.consumer_id);
  assert.ok(p.contracts.length && p.series.length && p.timeline.length && p.analytics.rank >= 1);
  assert.ok(p.crm && p.actions.length);
  const s = db.supplier360(c.supplier_id);
  assert.ok(s.kpi.debtors > 0 && s.top.length);
  assert.throws(() => db.consumer360(999999));
});
