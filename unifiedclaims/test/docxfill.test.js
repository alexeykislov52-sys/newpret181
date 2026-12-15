'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fillXml, buildTemplateData, buildLines, inspectTemplateXml, docxToHtml, textOf } = require('../src/core/docxFill');

// Минимальный документ: плейсхолдер разбит на три фрагмента, таблица услуг с шаблонной строкой и «Итого»
const run = (t, b) => `<w:r>${b ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t>${t}</w:t></w:r>`;
const cell = (t) => `<w:tc><w:p>${t ? run(t) : ''}</w:p></w:tc>`;
const XML = `<w:document><w:body><w:p>${run('Претензия № {PRET_', true)}${run('NOM', true)}${run('} для {NAME_POTREB}')}</w:p>
<w:tbl><w:tr>${cell('Услуга')}${cell('Период')}${cell('Долг')}${cell('Пени')}</w:tr>
<w:tr>${cell('{NAME_USL}')}${cell('{PERIODS}')}${cell('{REST1}')}${cell('{итого пени1}')}</w:tr>
<w:tr>${cell('Итого')}${cell('')}${cell('')}${cell('')}</w:tr></w:tbl><w:p>${run('{нет_такого}')}</w:p></w:body></w:document>`;
const claim = { id: 5, claim_ref: '7', consumer_name: 'ООО «Тест & Ко»', debt: 300, penalty: 3, total: 303, period: '01.09.2026' };
const lines = buildLines(claim, [{ service_name: 'Отопление', period: '01.09.2026', debt: 100, penalty: 1 }, { service_name: 'Вода', period: '01.09.2026', debt: 200, penalty: 2 }]);

test('плейсхолдеры в разбитых фрагментах, экранирование, неизвестные поля', () => {
  const r = fillXml(XML, buildTemplateData(claim, null, new Date(2026, 11, 2)), lines);
  const t = textOf(r.xml);
  assert.match(t, /Претензия № 7 для ООО «Тест & Ко»/);
  assert.ok(r.xml.includes('&amp;'));
  assert.deepEqual([...r.missing], ['нет_такого']);
  assert.ok(!t.includes('{'));
});

test('строка услуг размножается, «Итого» заполняется', () => {
  const r = fillXml(XML, buildTemplateData(claim), lines);
  const t = textOf(r.xml);
  assert.ok(t.includes('Отопление') && t.includes('Вода'));
  assert.equal((r.xml.match(/<w:tr>/g) || []).length, 4);
  assert.ok(/Итого[\s\S]*300,00[\s\S]*3,00/.test(t.replace(/\u00A0/g, '')));
});

test('без строк реестра — одна строка по сумме', () => {
  const l = buildLines(claim, []);
  assert.equal(l.length, 1); assert.equal(l[0].REST1, '300,00');
});

test('реальный бланк «Куркино»: все поля известны и заполняются', () => {
  const dir = path.join(__dirname, 'fixtures', 'kurkino-docx');
  const xml = fs.readFileSync(path.join(dir, 'document.xml'), 'utf8');
  assert.deepEqual(inspectTemplateXml(xml).unknown, []);
  const r = fillXml(xml, buildTemplateData({ ...claim, contract_number: '99К', kp_number: '123', premises_address: 'ул. Х', supplier_name: 'ГБУ' }), lines);
  assert.equal(r.missing.size, 0);
  const t = textOf(r.xml);
  assert.ok(t.includes('ООО «Тест & Ко»') && !/\{[A-Za-zА-Яа-я_ 0-9]+\}/.test(t));
  assert.match(docxToHtml(r.xml), /<table>/);
});
