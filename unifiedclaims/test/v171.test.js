'use strict';
// Регрессионные тесты версии 1.7.1: каждый тест воспроизводит ошибку, найденную при проверке кода.
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan, parseNumber, toNumber } = require('../src/core/importer');
const U = require('../src/core/utils');
const D = require('../src/core/docxFill');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uc171-'));
  const db = new AppDatabase(path.join(dir, 'x.sqlite'));
  try { return fn(db); } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
function seedClaim(db, { debt = 100, penalty = 10, withLine = true } = {}) {
  const sid = db.saveSupplier({ name: 'ГБУ Тест' });
  const cid = db.saveConsumer({ full_name: 'Иванов Иван', email: 'a@b.ru' });
  db.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,debt,penalty) VALUES(?,?,?,?,?,?)').run(cid, sid, 'Д-1', 'К-1', debt, penalty);
  const ct = db.listContracts(cid)[0].id;
  if (withLine) db.db.prepare('INSERT INTO debt_lines(contract_id,period,service_name,debt,penalty) VALUES(?,?,?,?,?)').run(ct, '01.01.2026', 'Отопление', debt, penalty);
  return { sid, cid, ct, claim: db.createClaim({ contract_id: ct }) };
}

const HEAD = ['Название организации', 'Номер договора', 'КП', 'Поставщик', 'REST1', 'итого пени1'];

test('1.7.1: строка «Итого по реестру» не импортируется как потребитель (\\b не работает с кириллицей)', () => {
  const rows = [HEAD,
    ['ООО Ромашка', 'Д-1', '100', 'ГБУ Тест', 1000, 50],
    ['Итого по реестру', 'Д-9', '999', 'ГБУ Тест', 1000, 50],
    ['Итоговая компания', 'Д-3', '102', 'ГБУ Тест', 5, 0]];
  const p = buildPlan([{ name: 'Sheet1', rows }], {});
  const names = p.consumers.map((c) => c.name);
  assert.deepEqual(names.sort(), ['ООО Ромашка', 'Итоговая компания'].sort());
  assert.ok(p.skipped.some((s) => s.reason === 'итоговая строка'));
});

test('1.7.1: суммы вида «1 234,56 руб.» и «1,234.56» читаются, нечисловые дают предупреждение, а не молчаливый 0', () => {
  assert.equal(parseNumber('1 234,56 руб.'), 1234.56);
  assert.equal(parseNumber('1,234.56'), 1234.56);
  assert.equal(parseNumber('₽ 100'), 100);
  assert.equal(parseNumber('1,234'), 1.234);   // русская запись не меняется
  assert.equal(parseNumber('abc'), null);
  assert.equal(toNumber('abc'), 0);
  const rows = [HEAD, ['ООО Лютик', 'Д-2', '101', 'ГБУ Тест', '1 234,56 руб.', 'нет данных']];
  const p = buildPlan([{ name: 'Sheet1', rows }], {});
  assert.equal(p.contracts[0].debt, 1234.56);
  assert.equal(p.stats.badNumbers, 1);
  assert.ok(p.warnings.some((w) => /Не удалось прочитать сумму/.test(w.text)));
});

test('1.7.1: saveSupplier атомарен — при конфликте района поставщик не создаётся наполовину', () => withDb((db) => {
  db.saveSupplier({ name: 'A', districts: ['X'] });
  assert.throws(() => db.saveSupplier({ name: 'B', districts: ['X'] }), /уже закреплён/);
  assert.deepEqual(db.listSuppliers().map((s) => s.name), ['A']);
  // строковый id при редактировании не должен давать ложное «уже есть в базе»
  const id = db.listSuppliers()[0].id;
  assert.doesNotThrow(() => db.saveSupplier({ id: String(id), name: 'A', districts: ['X'] }));
}));

test('1.7.1: ручное изменение сумм претензии убирает устаревшие строки услуг', () => withDb((db) => {
  const { claim } = seedClaim(db);
  assert.equal(db.claimLines(claim).length, 1);
  db.updateClaim({ id: claim, debt: 5000, penalty: 0, period: '', claim_ref: '1' });
  assert.equal(db.claimLines(claim).length, 0);
  assert.equal(db.getClaim(claim).total, 5000);
}));

test('1.7.1: правка только номера/периода не трогает строки услуг, если суммы те же', () => withDb((db) => {
  const { claim } = seedClaim(db);
  db.updateClaim({ id: claim, debt: 100, penalty: 10, period: 'январь', claim_ref: '77' });
  assert.equal(db.claimLines(claim).length, 1);
}));

test('1.7.1: номер претензии с пробелом отклоняется (по нему ищутся отчёты о недоставке)', () => withDb((db) => {
  const { claim, ct } = seedClaim(db);
  assert.throws(() => db.updateClaim({ id: claim, debt: 100, penalty: 10, claim_ref: '12 А' }), /пробел/);
  assert.throws(() => db.createClaim({ contract_id: ct, claim_ref: 'А 1' }), /пробел/);
}));

test('1.7.1: есть индексы по внешним ключам (запросы по claims.contract_id и sends.claim_id не сканируют таблицу)', () => withDb((db) => {
  const plan = (sql) => db.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(1).map((r) => r.detail).join(' ');
  assert.match(plan('SELECT id FROM claims WHERE contract_id=?'), /USING (COVERING )?INDEX/);
  assert.match(plan("SELECT id FROM sends WHERE claim_id=? AND status='sent'"), /USING (COVERING )?INDEX/);
  assert.match(plan('SELECT id FROM contracts WHERE consumer_id=?'), /USING (COVERING )?INDEX/);
}));

test('1.7.1: listConsumers({id}) возвращает одну карточку той же формы', () => withDb((db) => {
  const { cid } = seedClaim(db);
  db.saveConsumer({ full_name: 'Петров', email: '' });
  const one = db.listConsumers({ id: cid });
  assert.equal(one.length, 1);
  assert.equal(one[0].id, cid);
  assert.equal(one[0].contracts_count, 1);
}));

test('1.7.1: повторная отметка платежа рассрочки не дублирует запись в хронологии', () => withDb((db) => {
  const { cid } = seedClaim(db);
  const caseId = db.crmOpenCaseFor(cid, {});
  const planId = db.crmCreatePlan(caseId, { count: 2, firstDate: '2030-01-01' });
  const item = db.crmGetCase(caseId).plans.find((p) => p.id === planId).items[0].id;
  db.crmPayPlanItem(item); db.crmPayPlanItem(item);
  const pay = db.crmGetCase(caseId).timeline.filter((t) => t.kind === 'payment');
  assert.equal(pay.length, 1);
}));

test('1.7.1: управляющие символы из Excel не попадают в XML бланка', () => {
  const x = D.fillXml('<w:p><w:r><w:t>{NAME_POTREB}</w:t></w:r></w:p>', { NAME_POTREB: 'Ив\u000bан\u0001ов & Ко' }, []);
  assert.ok(x.xml.includes('Иванов &amp; Ко'));
  assert.ok(!/[\u0000-\u0008\u000B\u000C]/.test(x.xml));
});

test('1.7.1: типографика, деньги и email', () => {
  const vis = (s) => [...s].map((c) => (c === '\u00A0' ? '~' : c)).join('');
  assert.equal(vis(U.typographyText('в д. 5 и на к. 2')), 'в д.~5 и~на~к.~2');   // как в макросе: слово в самом начале строки не затрагивается, но подряд идущие «д. 5 и на к.» обрабатываются все
  assert.equal(U.formatDebtMoney(-0.001), '0,00');                                  // без «-0,00»
  assert.equal(U.formatDebtMoney(1.005), '1,01');
  assert.equal(U.formatDebtMoney(-1234.5), '-1\u00A0234,50');
  assert.equal(U.cleanEmail('Mailto:A@B.ru'), 'a@b.ru');
});

test('1.7.1: долг закрывается по договору — у потребителя остаётся только договор из нового реестра', () => withDb((db) => {
  const r1 = [HEAD,
    ['ООО Ромашка', 'Д-1', '100', 'ГБУ Тест', 1000, 50],
    ['ООО Ромашка', 'Д-2', '200', 'ГБУ Тест', 700, 30]];
  db.applyPlan(buildPlan([{ name: 'Sheet1', rows: r1 }], {}), 'r1.xlsx');
  const r2 = [HEAD, ['ООО Ромашка', 'Д-1', '100', 'ГБУ Тест', 400, 0]];   // Д-2 оплачен
  const plan2 = buildPlan([{ name: 'Sheet1', rows: r2 }], {});
  assert.equal(db.diffPlan(plan2).zeroed.contracts, 1);
  const res = db.applyPlan(plan2, 'r2.xlsx');
  assert.equal(res.zeroedContracts, 1);
  const cid = db.listConsumers({})[0].id;
  const by = Object.fromEntries(db.listContracts(cid).map((c) => [c.contract_number, c]));
  assert.equal(by['Д-1'].debt, 400);
  assert.equal(by['Д-2'].debt, 0);
  assert.equal(by['Д-2'].penalty, 0);
}));
