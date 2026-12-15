'use strict';
// Заполнение бланков Word (.docx) без внешних библиотек: работает с XML документа.
//  • плейсхолдеры {NAME_POTREB}, {claim_ref} и т. п., даже если Word разбил их на несколько фрагментов;
//  • строка таблицы с тегами услуг ({NAME_USL}, {PERIODS}, {REST1}, {итого пени1}) повторяется для каждой услуги;
//  • строка «Итого» заполняется суммами;
//  • HTML-предпросмотр результата (без Word).
const { sumInWords } = require('./sumInWords');

const LINE_TAGS = ['NAME_USL', 'PERIODS', 'REST1', 'итого пени1', 'service_name', 'service_period', 'service_debt', 'service_penalty'];

const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
// Управляющие символы (вертикальная табуляция и др.) недопустимы в XML: Word сообщил бы, что файл повреждён.
// Они встречаются в ячейках Excel, скопированных из других систем.
const XML_BAD = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const esc = (s) => String(s).replace(XML_BAD, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const money = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dateRu = (d) => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;

/** Данные для подстановки: поддерживаются имена из макроса (PRET_NOM, NAME_POTREB…) и новые (claim_ref, consumer_name…). */
function buildTemplateData(claim, signatory, now = new Date()) {
  const sig = signatory || {};
  const d = {
    // имена из макроса
    PRET_DATE: dateRu(now), PRET_NOM: claim.claim_ref || String(claim.id || ''),
    NAME_POTREB: claim.consumer_name || '', DOG_NAB: claim.contract_number || '', TERR_NAME: claim.premises_address || '',
    KP_NOM: claim.kp_number || '', NAME_GBU: claim.supplier_name || '', 'АО': claim.supplier_ao || '', EMAIL: claim.consumer_email || '',
    SUMM_ALLDOLG_NAME: sumInWords(claim.total), SUMM_DOLG_NAME: sumInWords(claim.debt), SUMM_PENI_NAME: sumInWords(claim.penalty),
    // новые имена
    claim_ref: claim.claim_ref || String(claim.id || ''), claim_date: dateRu(now),
    consumer_name: claim.consumer_name || '', consumer_email: claim.consumer_email || '',
    supplier_name: claim.supplier_name || '', inn: claim.inn || '', kpp: claim.kpp || '', ogrn: claim.ogrn || '',
    legal_address: claim.legal_address || '', premises_address: claim.premises_address || '',
    contract_number: claim.contract_number || '', kp_number: claim.kp_number || '', period: claim.period || '',
    debt_amount: money(claim.debt), penalty_amount: money(claim.penalty), total_amount: money(claim.total),
    debt_words: sumInWords(claim.debt), penalty_words: sumInWords(claim.penalty), total_words: sumInWords(claim.total),
    bank_name: claim.bank_name || '', bik: claim.bik || '', corr_account: claim.corr_account || '', payment_account: claim.payment_account || '',
    supplier_phone: claim.supplier_phone || '', supplier_email: claim.supplier_email || '',
    signatory_name: sig.full_name || '', signatory_position: sig.position || '', signatory_authority: sig.authority || '', signatory_signature: sig.signature_text || '',
    TOTAL_REST: money(claim.debt), TOTAL_PENI: money(claim.penalty),
  };
  return d;
}

/** Строки таблицы услуг; если услуг нет (сумма введена вручную) — одна итоговая строка. */
function buildLines(claim, lines) {
  const src = lines && lines.length ? lines : [{ service_name: 'Задолженность по договору', period: claim.period || '', debt: claim.debt, penalty: claim.penalty }];
  return src.map((l) => ({
    NAME_USL: String(l.service_name || '').trim(), PERIODS: l.period || '', REST1: money(l.debt), 'итого пени1': money(l.penalty),
    service_name: String(l.service_name || '').trim(), service_period: l.period || '', service_debt: money(l.debt), service_penalty: money(l.penalty),
  }));
}

// ---------- подстановка в абзацах ----------
const T_RE = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
const TAG_RE = /\{([^{}]+)\}/g;

function replaceInParagraph(pXml, data, missing) {
  if (!pXml.includes('{')) return pXml;
  const nodes = [];
  let m;
  T_RE.lastIndex = 0;
  while ((m = T_RE.exec(pXml))) nodes.push({ start: m.index, full: m[0], text: unesc(m[1]) });
  if (!nodes.length) return pXml;
  const combined = nodes.map((n) => n.text).join('');
  if (!combined.includes('{')) return pXml;

  const bounds = [];
  let acc = 0;
  for (const n of nodes) { bounds.push([acc, acc + n.text.length]); acc += n.text.length; }
  const locate = (pos, isEnd) => {
    for (let i = 0; i < nodes.length; i++) {
      const [a, b] = bounds[i];
      if (isEnd ? (pos > a && pos <= b) : (pos >= a && pos < b)) return i;
    }
    return nodes.length - 1;
  };

  const out = nodes.map((n) => n.text.split(''));
  const edits = [];
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(combined))) {
    const name = m[1].trim();
    const has = Object.prototype.hasOwnProperty.call(data, name);
    if (!has && !name) continue;
    if (!has) missing.add(name);
    edits.push({ s: m.index, e: m.index + m[0].length, v: has ? String(data[name] ?? '') : '' });
  }
  if (!edits.length) return pXml;
  for (const ed of edits) {
    const i = locate(ed.s, false), j = locate(ed.e, true);
    for (let k = i; k <= j; k++) {
      const [a] = bounds[k];
      const from = Math.max(ed.s, a) - a;
      const to = Math.min(ed.e, bounds[k][1]) - a;
      for (let c = from; c < to; c++) out[k][c] = '';
    }
    const [ai] = bounds[i];
    out[i][ed.s - ai] = ed.v; // значение — в первый затронутый фрагмент: формат (жирный и т. д.) сохраняется
  }

  // пересборка XML абзаца
  let result = '', last = 0;
  nodes.forEach((n, idx) => {
    result += pXml.slice(last, n.start);
    const open = n.full.slice(0, n.full.indexOf('>') + 1).replace(/^<w:t\b/, '<w:t xml:space="preserve"').replace(/xml:space="preserve"(\s+xml:space="[^"]*")/, 'xml:space="preserve"');
    result += open + esc(out[idx].join('')) + '</w:t>';
    last = n.start + n.full.length;
  });
  return result + pXml.slice(last);
}

const P_RE = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
const ROW_RE = /<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/g;
const CELL_RE = /<w:tc>[\s\S]*?<\/w:tc>/g;

const textOf = (xml) => { const t = []; let m; T_RE.lastIndex = 0; while ((m = T_RE.exec(xml))) t.push(unesc(m[1])); return t.join(''); };

function fillParagraphs(xml, data, missing) {
  return xml.replace(P_RE, (p) => replaceInParagraph(p, data, missing));
}

function setEmptyCell(cellXml, value, bold = true) {
  if (textOf(cellXml).trim()) return cellXml;
  const run = `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(value)}</w:t></w:r>`;
  if (/<\/w:p>/.test(cellXml)) return cellXml.replace(/<\/w:p>/, run + '</w:p>');
  return cellXml.replace('</w:tc>', `<w:p>${run}</w:p></w:tc>`);
}

/** Заполняет XML одной части документа. Возвращает { xml, missing:Set } */
function fillXml(xml, data, lines, missing = new Set()) {
  // 1. строки-шаблоны услуг размножаются
  xml = xml.replace(ROW_RE, (row) => {
    const txt = textOf(row);
    const isLineRow = LINE_TAGS.some((t) => txt.includes('{' + t + '}'));
    if (isLineRow) return lines.map((ln) => fillParagraphs(row, { ...data, ...ln }, missing)).join('');
    if (/^\s*Итого\s*$/i.test(textOf((row.match(CELL_RE) || [''])[0]))) {
      const cells = row.match(CELL_RE) || [];
      if (cells.length >= 4) {
        const sumDebt = lines.reduce((a, l) => a + parseMoney(l.REST1), 0);
        const sumPen = lines.reduce((a, l) => a + parseMoney(l['итого пени1']), 0);
        let i = 0;
        return row.replace(CELL_RE, (c) => {
          i++;
          if (i === 3) return setEmptyCell(c, money(sumDebt));
          if (i === 4) return setEmptyCell(c, money(sumPen));
          return c;
        });
      }
    }
    return row;
  });
  // 2. остальные плейсхолдеры
  xml = fillParagraphs(xml, data, missing);
  return { xml, missing };
}

function parseMoney(s) { return Number(String(s).replace(/[\s\u00A0]/g, '').replace(',', '.')) || 0; }

const PARTS_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;

/** Рендер .docx: zipLib — конструктор PizZip (или совместимый синхронный). Возвращает Buffer и список неизвестных тегов. */
function renderDocx(templateBuffer, claim, lines, signatory, ZipLib, now = new Date()) {
  const zip = new ZipLib(templateBuffer);
  const data = buildTemplateData(claim, signatory, now);
  const rows = buildLines(claim, lines);
  const missing = new Set();
  for (const name of Object.keys(zip.files)) {
    if (!PARTS_RE.test(name)) continue;
    const res = fillXml(zip.file(name).asText(), data, rows, missing);
    zip.file(name, res.xml);
  }
  return { buffer: zip.generate({ type: 'nodebuffer', compression: 'DEFLATE' }), missing: [...missing] };
}

/** Какие теги есть в бланке: известные / неизвестные. */
function inspectTemplateXml(xml) {
  const names = new Set();
  const sample = buildTemplateData({ total: 0, debt: 0, penalty: 0 }, null);
  for (const p of xml.match(P_RE) || []) {
    const t = textOf(p);
    let m; TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(t))) names.add(m[1].trim());
  }
  const known = [], unknown = [];
  for (const n of names) (Object.prototype.hasOwnProperty.call(sample, n) || LINE_TAGS.includes(n) ? known : unknown).push(n);
  return { known: known.sort(), unknown: unknown.sort() };
}

function inspectDocx(buffer, ZipLib) {
  const zip = new ZipLib(buffer);
  const all = { known: new Set(), unknown: new Set() };
  for (const name of Object.keys(zip.files)) {
    if (!PARTS_RE.test(name)) continue;
    const r = inspectTemplateXml(zip.file(name).asText());
    r.known.forEach((x) => all.known.add(x));
    r.unknown.forEach((x) => all.unknown.add(x));
  }
  return { known: [...all.known].sort(), unknown: [...all.unknown].sort() };
}

// ---------- HTML-предпросмотр ----------
function runHtml(runXml) {
  const rpr = (runXml.match(/<w:rPr>[\s\S]*?<\/w:rPr>/) || [''])[0];
  const on = (tag) => new RegExp(`<w:${tag}(?:\\s+w:val="(?!0|false|none)[^"]*")?\\s*/>`).test(rpr);
  let inner = '';
  const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br(?:\s[^>]*)?\/>/g;
  let m;
  while ((m = re.exec(runXml))) {
    if (m[1] !== undefined) inner += esc(unesc(m[1]));
    else if (m[0].startsWith('<w:tab')) inner += '&emsp;';
    else inner += /w:type="page"/.test(m[0]) ? '<span class="pagebreak"></span>' : '<br>';
  }
  if (!inner) return '';
  if (on('b')) inner = `<b>${inner}</b>`;
  if (on('i')) inner = `<i>${inner}</i>`;
  if (on('u')) inner = `<u>${inner}</u>`;
  return inner;
}

function paragraphHtml(p) {
  const jc = (p.match(/<w:pPr>[\s\S]*?<w:jc w:val="(\w+)"/) || [])[1];
  const align = { center: 'center', both: 'justify', right: 'right', end: 'right', left: 'left', start: 'left' }[jc] || 'left';
  const inner = (p.match(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g) || []).map(runHtml).join('');
  if (!inner.trim()) return '<p class="empty">&nbsp;</p>';
  return `<p style="text-align:${align}">${inner}</p>`;
}

function docxToHtml(documentXml) {
  const body = (documentXml.match(/<w:body>([\s\S]*)<\/w:body>/) || [, documentXml])[1];
  const out = [];
  const re = /<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = re.exec(body))) {
    if (m[0].startsWith('<w:tbl>')) {
      const rows = (m[0].match(ROW_RE) || []).map((r) => '<tr>' + (r.match(CELL_RE) || []).map((c) => '<td>' + ((c.match(P_RE) || []).map(paragraphHtml).join('')) + '</td>').join('') + '</tr>');
      out.push(`<table>${rows.join('')}</table>`);
    } else out.push(paragraphHtml(m[0]));
  }
  return out.join('\n');
}

module.exports = { buildTemplateData, buildLines, fillXml, renderDocx, inspectTemplateXml, inspectDocx, docxToHtml, money, dateRu, LINE_TAGS, textOf };
