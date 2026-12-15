'use strict';
// Перенос вспомогательных функций макроса UnifiedClaims.

const NBSP = '\u00A0';
const ZWSP = '\u200B';

// CleanHeaderText: NBSP -> пробел, Trim, нижний регистр
function cleanHeaderText(text) {
  return String(text ?? '').split(NBSP).join(' ').trim().toLowerCase();
}

// KeyPart: числа форматируются как "0.############", строки - Trim с заменой NBSP
function keyPart(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Error) return '';
  if (typeof v === 'number') {
    let s = v.toFixed(12);
    if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  return String(v).split(NBSP).join(' ').trim();
}

// MakeJoinKey: КП|Номер договора|ID_DOG; пустая часть -> пустой ключ
function makeJoinKey(kp, dog, idDog) {
  const p1 = keyPart(kp);
  const p2 = keyPart(dog);
  const p3 = keyPart(idDog);
  if (!p1 || !p2 || !p3) return '';
  return `${p1}|${p2}|${p3}`;
}

// Словари VBA сравнивают ключи без учёта регистра (vbTextCompare)
const normKey = (k) => String(k).toLowerCase();

// CleanFileName: недопустимые символы -> "_", пробелы удаляются
function cleanFileName(value) {
  return String(value ?? '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/ /g, '');
}

// CleanFolderName: недопустимые символы -> пробел
function cleanFolderName(value) {
  return String(value ?? '').trim().replace(/[\\/:*?"<>|]/g, ' ').trim();
}

// CleanEmail
function cleanEmail(text) {
  let r = String(text ?? '');
  r = r.split(NBSP).join(' ').replace(/[\r\n]/g, ' ').replace(/"/g, '').replace(/[<>]/g, '');
  r = r.replace(/mailto:/gi, '').trim();
  while (r.length > 0 && r[0] === '=') r = r.slice(1).trim();
  return r.replace(/ /g, '').trim().toLowerCase();
}

// DebtToNumber: число или число-текст (пробелы и NBSP убираются), иначе 0
function debtToNumber(v) {
  if (v === null || v === undefined || v instanceof Error || v === '') return 0;
  if (typeof v === 'number') return v;
  const s = String(v).split(NBSP).join('').replace(/ /g, '').trim().replace(',', '.');
  if (s === '' || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return 0;
  return Number(s);
}

// FormatDebtMoney: Format(x, "#,##0.00") - разделитель тысяч по ru-RU (NBSP), запятая
function formatDebtMoney(v) {
  const n = debtToNumber(v);
  const cents = Math.round((Math.abs(n) + Number.EPSILON) * 100);   // 1.005 → 1,01, как в Excel
  const fixed = (cents / 100).toFixed(2);
  const [int, frac] = fixed.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  return `${n < 0 && cents > 0 ? '-' : ''}${grouped},${frac}`;   // «-0,00» не выводим
}

const pad2 = (x) => String(x).padStart(2, '0');
const formatDate = (d) => `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;

// FormatDebtValue: период; даты -> dd.mm.yyyy
function formatDebtValue(v) {
  if (v === null || v === undefined || v instanceof Error) return '';
  if (v instanceof Date) return formatDate(v);
  return String(v);
}

// TypographyText: неразрывный пробел после служебных слов и адресных сокращений
const TYPO_RX = new RegExp(
  '(?<= )(и|а|но|да|или|либо|то|же|бы|ли|в|во|на|по|о|об|от|до|для|без|при|у|к|ко|с|со|из|из-за|над|под|перед|за|через|между|около|возле|вдоль|вопреки|благодаря|несмотря|что|чтобы|если|когда|пока|как|так|не|ни|' +
  'г\\.|ул\\.|д\\.|дом|кв\\.|к\\.|корп\\.|стр\\.|пр-т|пр\\.|просп\\.|пер\\.|пл\\.|ш\\.|шоссе|б-р|бул\\.|наб\\.|обл\\.|р-н|пос\\.|с\\.|д\\.п\\.|кп\\.|мкр\\.|мкрн\\.|жил\\. комплекс|жил\\.комплекс) ',
  'gi'
);   // (?<= ) — пробел перед словом не «съедается», поэтому подряд идущие «в на по» обрабатываются все
function typographyText(s) {
  s = String(s ?? '').split('(').join(ZWSP + '(');
  return s.replace(TYPO_RX, (_, w) => `${w}${NBSP}`);
}

// Имя Word-файла письма (ПолучитьИмяФайлаПисьма)
function letterFileName(kpNom, idDog, rowNumber) {
  const kp = cleanFileName(kpNom);
  const id = cleanFileName(idDog);
  if (kp && id) return `KP_${kp}_${id}.docx`;
  if (kp) return `KP_${kp}.docx`;
  if (id) return `ID_DOG_${id}.docx`;
  return `Письмо_строка_${rowNumber}.docx`;
}

module.exports = {
  cleanHeaderText, keyPart, makeJoinKey, normKey, cleanFileName, cleanFolderName,
  cleanEmail, debtToNumber, formatDebtMoney, formatDebtValue, formatDate,
  typographyText, letterFileName,
};
