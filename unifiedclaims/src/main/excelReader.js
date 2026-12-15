'use strict';
// Чтение любых табличных файлов: .xlsx .xlsm .xlsb .xls .ods .csv .tsv .txt
// Возвращает листы вида { name, rows } — массивы строк со значениями ячеек.
const fs = require('node:fs');
const path = require('node:path');
const { decodeBuffer, parseCsv } = require('../core/csv');

const SUPPORTED = ['.xlsx', '.xlsm', '.xlsb', '.xls', '.xltx', '.ods', '.fods', '.csv', '.tsv', '.txt'];

function readTable(file) {
  const ext = path.extname(file).toLowerCase();
  if (!SUPPORTED.includes(ext)) throw new Error(`Формат ${ext || 'без расширения'} не поддерживается. Допустимы: ${SUPPORTED.join(', ')}.`);
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('Файл пустой.');

  if (['.csv', '.tsv', '.txt'].includes(ext)) {
    return [{ name: path.basename(file, ext), rows: parseCsv(decodeBuffer(buf), ext === '.tsv' ? '\t' : undefined) }];
  }
  const XLSX = require('xlsx');
  // Формат определяется по содержимому, а не по расширению: «.xls», внутри которого xlsx, тоже откроется
  let wb;
  try {
    wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellNF: false, cellText: false, dense: false });
  } catch (e) {
    throw new Error('Не удалось прочитать файл: ' + e.message + '. Если файл защищён паролем — снимите защиту и повторите.');
  }
  const out = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) { out.push({ name, rows: [], hidden: isHidden(wb, name) }); continue; }
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '', blankrows: false });
    out.push({ name, rows: trimRows(rows), hidden: isHidden(wb, name) });
  }
  if (!out.length) throw new Error('В файле нет листов.');
  return out;
}

function isHidden(wb, name) {
  const i = wb.SheetNames.indexOf(name);
  const s = wb.Workbook && wb.Workbook.Sheets && wb.Workbook.Sheets[i];
  return !!(s && s.Hidden);
}

// Убираем «хвост» пустых строк и пустые столбцы справа (в файлах из выгрузок бывают тысячи пустых строк)
function trimRows(rows) {
  let last = rows.length - 1;
  const blank = (r) => !r || r.every((v) => v === '' || v === null || v === undefined);
  while (last >= 0 && blank(rows[last])) last--;
  return rows.slice(0, last + 1);
}

module.exports = { readTable, SUPPORTED };
