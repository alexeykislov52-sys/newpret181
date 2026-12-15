'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { sumInWords } = require('../src/core/sumInWords');
const u = require('../src/core/utils');

test('сумма прописью: типовые значения', () => {
  assert.equal(sumInWords(0), '0,00 (ноль рублей 00 копеек)');
  assert.equal(sumInWords(1234.56), '1 234,56 (одна тысяча двести тридцать четыре рубля 56 копеек)');
  assert.equal(sumInWords(21.01), '21,01 (двадцать один рубль 01 копейка)');
  assert.equal(sumInWords(11000), '11 000,00 (одиннадцать тысяч рублей 00 копеек)');
  assert.equal(sumInWords(100000), '100 000,00 (сто тысяч рублей 00 копеек)');
  assert.equal(sumInWords(2500000.5), '2 500 000,50 (два миллиона пятьсот тысяч рублей 50 копеек)');
  assert.equal(sumInWords(19.999), '20,00 (двадцать рублей 00 копеек)');
});

test('сумма прописью: исправленные случаи', () => {
  assert.equal(sumInWords(0.5), '0,50 (ноль рублей 50 копеек)');
  assert.equal(sumInWords(20000000), '20 000 000,00 (двадцать миллионов рублей 00 копеек)');
  assert.equal(sumInWords(125000000.07), '125 000 000,07 (сто двадцать пять миллионов рублей 07 копеек)');
  assert.equal(sumInWords(1000000), '1 000 000,00 (один миллион рублей 00 копеек)');
  assert.equal(sumInWords(21000), '21 000,00 (двадцать одна тысяча рублей 00 копеек)');
  assert.equal(sumInWords(2002), '2 002,00 (две тысячи два рубля 00 копеек)');
  assert.equal(sumInWords(112112.12), '112 112,12 (сто двенадцать тысяч сто двенадцать рублей 12 копеек)');
  assert.equal(sumInWords(1500000000), '1 500 000 000,00 (один миллиард пятьсот миллионов рублей 00 копеек)');
  assert.equal(sumInWords(5000), '5 000,00 (пять тысяч рублей 00 копеек)');
  assert.equal(sumInWords(3.01), '3,01 (три рубля 01 копейка)');
});

test('ключи и очистка', () => {
  assert.equal(u.keyPart(12), '12');
  assert.equal(u.keyPart(12.5), '12.5');
  assert.equal(u.keyPart(' A\u00A0B '), 'A B');
  assert.equal(u.makeJoinKey(1, 'Д-5', 7), '1|Д-5|7');
  assert.equal(u.makeJoinKey(1, '', 7), '');
  assert.equal(u.cleanFileName(' a/b c:d '), 'a_bc_d');
  assert.equal(u.cleanFolderName('Центр: 1/2'), 'Центр  1 2');
  assert.equal(u.cleanEmail(' =<mailto:Test@Mail.RU> '), 'test@mail.ru');
  assert.equal(u.letterFileName('5', '77', 3), 'KP_5_77.docx');
  assert.equal(u.letterFileName('', '', 3), 'Письмо_строка_3.docx');
});

test('деньги и типографика', () => {
  assert.equal(u.debtToNumber('1 234,50'), 1234.5);
  assert.equal(u.debtToNumber('abc'), 0);
  assert.equal(u.formatDebtMoney(1234567.891), '1\u00A0234\u00A0567,89');
  assert.equal(u.typographyText('г. Москва, ул. Ленина в доме'), 'г. Москва, ул.\u00A0Ленина в\u00A0доме');
  assert.ok(u.typographyText('дом (А)').includes('\u200B('));
});

const ref = [
  ['Район', 'АО', 'NAME_GBU'],
  ['Арбат', 'ЦАО', 'ГБУ Арбат'],
  ['Хамовники', 'ЦАО', 'ГБУ Хамовники'],
];
const head = ['Район', 'Адрес', 'Название организации', 'КП', 'Номер договора', 'Открыт/Закрыт', 'ID_DOG', 'NAME_USL', 'PERIODS', 'REST1', 'x', 'y', 'z', 'w', 'итого пени1'];
// столбцы J (индекс 9) и O (индекс 14) - долг и пени
const mk = (rayon, name, kp, dog, id, usl, per, rest, pen) =>
  [rayon, 'ул. А', name, kp, dog, 'Открыт', id, usl, per, rest, '', '', '', '', pen];
const sheet1 = [
  head,
  mk('Арбат', 'Физическое лицо Иванов', 1, 'Д-1', 10, 'Отопление', '01.2026', 100, 5),
  mk('Арбат', 'Физическое лицо Иванов', 1, 'Д-1', 10, 'Вода', '01.2026', 50.5, 2.5),
  mk('Хамовники', 'Департамент городского имущества г. Москвы', 2, 'Д-2', 20, 'Отопление', '01.2026', 999, 9),
  mk('Неизвестный', 'ООО Ромашка', 3, 'Д-3', 30, 'Отопление', '01.2026', 10, 1),
];
