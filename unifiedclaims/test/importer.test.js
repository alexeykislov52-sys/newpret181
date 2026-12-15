'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPlan, analyzeWorkbook, detectColumns, parseEmails, toNumber } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');
const sheet1 = { name: 'Sheet1', rows };

test('столбцы распознаются по названию, а не по сдвинутому индексу', () => {
  const a = analyzeWorkbook([sheet1]);
  assert.equal(a.registrySheet, 'Sheet1');
  const m = a.sheets[0].mapping;
  assert.equal(rows[0][m.consumer], 'Название организации');
  assert.equal(rows[0][m.address], 'Адрес');
  assert.equal(rows[0][m.debt], 'REST1');
});

test('реальный реестр: потребителей много, а не один «открыт»', () => {
  const p = buildPlan([sheet1], { defaultSupplier: 'ГБУ «Жилищник района Куркино»' });
  assert.equal(p.stats.rowsTotal, 154);
  assert.equal(p.stats.consumers, 19);
  assert.equal(p.stats.contracts, 25);
  assert.ok(!p.consumers.some((c) => /^(открыт|закрыт)$/i.test(c.name)));
  assert.ok(p.suppliers.every((s) => !/ул\.|шоссе|дом/i.test(s.name)));
  assert.equal(p.suppliers.length, 1);
  assert.ok(p.stats.debtTotal > 1000000);
});

test('без справочника и поставщика: строки не импортируются молча, а требуют решения', () => {
  const p = buildPlan([sheet1], {});
  assert.equal(p.stats.noSupplierRows, 154);
  assert.equal(p.stats.contracts, 0);
  assert.equal(p.unresolvedDistricts[0].district, 'Куркино');
  assert.ok(p.warnings.some((w) => w.level === 'error'));
});

test('ручной поставщик по району', () => {
  const p = buildPlan([sheet1], { districtSupplier: { Куркино: 'ГБУ Куркино' } });
  assert.equal(p.suppliers[0].name, 'ГБУ Куркино');
  assert.equal(p.stats.contracts, 25);
});

const REF = [['Район', 'АО', 'Адрес', 'NAME_GBU', 'ИНН'], ['Куркино', 'СЗАО', 'Куркинское ш., д. 38', 'ГБУ «Жилищник района Куркино»', '7733899423'], ['Митино', 'СЗАО', 'ул. Митинская, д. 1', 'ГБУ «Жилищник района Митино»', '7700000001']];
test('лист «Справочник»: поставщик берётся из NAME_GBU, а не из столбца «Адрес»', () => {
  const p = buildPlan([sheet1, { name: 'Справочник', rows: REF }], {});
  assert.equal(p.referenceSheet, 'Справочник');
  assert.deepEqual(p.suppliers.map((s) => s.name).sort(), ['ГБУ «Жилищник района Куркино»', 'ГБУ «Жилищник района Митино»']);
  assert.equal(p.suppliers.find((s) => /Куркино/.test(s.name)).requisites.inn, '7733899423');
  assert.equal(p.stats.contracts, 25);
});

test('если выбран столбец с адресами как поставщик — предупреждение', () => {
  const p = buildPlan([sheet1, { name: 'Справочник', rows: REF }], { refMapping: { supplier: 2 } });
  assert.ok(p.warnings.some((w) => /адреса/i.test(w.text)));
});

test('заголовки в любом регистре, с пробелами и не в первой строке', () => {
  const data = [['Выгрузка за декабрь'], [], ['  НАИМЕНОВАНИЕ  ОРГАНИЗАЦИИ ', 'Номер договора', 'ПОСТАВЩИК', 'Долг'], ['ООО Ромашка', '12', 'ГБУ А', '1 234,50'], ['ООО Ромашка', '12', 'ГБУ А', 100]];
  const p = buildPlan([{ name: 'Лист1', rows: data }], {});
  assert.equal(p.stats.consumers, 1);
  assert.equal(p.contracts[0].supplier, 'ГБУ А');
  assert.equal(p.contracts[0].debt, 1334.5);
});

test('утилиты: email и числа', () => {
  assert.deepEqual(parseEmails('A@b.ru; bad, c@d.com').valid, ['a@b.ru', 'c@d.com']);
  assert.equal(toNumber('1 234,56'), 1234.56);
  assert.deepEqual(detectColumns(['КП', 'Район']), { kp: 0, district: 1 });
});

test('Департамент городского имущества исключается', () => {
  const data = [['Название организации', 'Номер договора', 'Поставщик'], ['Департамент городского имущества города Москвы', '1', 'ГБУ'], ['ООО А', '2', 'ГБУ']];
  const p = buildPlan([{ name: 'S', rows: data }], {});
  assert.equal(p.stats.consumers, 1); assert.equal(p.stats.excluded, 1);
});
