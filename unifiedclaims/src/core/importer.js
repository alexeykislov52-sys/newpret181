'use strict';
// Импорт реестра из Excel/CSV: распознавание листов и столбцов, построение плана.
// Модуль чистый (без Electron, SQLite и чтения файлов): на входе листы вида
// { name, rows: any[][] }, на выходе анализ и план записей. Запись в базу делает AppDatabase.

const NBSP = '\u00A0';

// Нормализация заголовка: регистр, ё, NBSP, пунктуация, повторные пробелы.
function normHeader(v) {
  return String(v ?? '')
    .split(NBSP).join(' ')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9_ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Поля реестра и справочника. exact — полное совпадение заголовка, part — вхождение (только составные фразы).
const FIELDS = {
  consumer: {
    label: 'Потребитель (название организации / ФИО)', required: true,
    exact: ['название организации', 'наименование организации', 'наименование потребителя', 'название потребителя',
      'потребитель', 'фио', 'ф и о', 'name_potreb', 'контрагент', 'плательщик', 'собственник', 'арендатор', 'организация'],
    weak: ['наименование', 'название'],
    part: ['название организации', 'наименование организации', 'наименование потребителя'],
  },
  contract: { label: 'Номер договора', required: true, exact: ['номер договора', 'договор', 'n договора', 'no договора', 'dog_nab', 'номер дог'], part: ['номер договора'] },
  kp: { label: 'КП (код плательщика)', exact: ['кп', 'номер кп', 'n кп', 'код плательщика', 'kp_nom', 'код кп'], part: ['код плательщика'] },
  address: { label: 'Адрес помещения', exact: ['адрес', 'адрес помещения', 'адрес объекта', 'terr_name', 'адрес потребителя', 'помещение'], part: ['адрес помещения', 'адрес объекта'] },
  external_id: { label: 'ID договора', exact: ['id_dog', 'id договора', 'идентификатор договора', 'id дог'], part: [] },
  supplier: {
    label: 'Поставщик (в строках реестра)',
    exact: ['поставщик', 'name_gbu', 'гбу', 'название гбу', 'наименование гбу', 'управляющая организация', 'название поставщика',
      'наименование поставщика', 'исполнитель', 'ук'],
    part: ['наименование поставщика', 'название поставщика', 'управляющая организация'],
  },
  district: { label: 'Район', exact: ['район', 'муниципальный район', 'terr', 'rayon'], part: [] },
  ao: { label: 'Округ (АО)', exact: ['ао', 'округ', 'административный округ'], part: ['административный округ'] },
  email: { label: 'Email', exact: ['почта', 'email', 'e mail', 'электронная почта', 'эл почта', 'адрес электронной почты', 'mail'], part: ['электронн'] },
  phone: { label: 'Телефон', exact: ['телефон', 'тел', 'контактный телефон'], part: [] },
  inn: { label: 'ИНН потребителя', exact: ['инн', 'инн потребителя'], part: [] },
  status: { label: 'Открыт/Закрыт', exact: ['открыт закрыт', 'статус договора', 'состояние договора', 'статус'], part: [] },
  period: { label: 'Период задолженности', exact: ['periods', 'период', 'период образования задолженности', 'период задолженности'], part: [] },
  service: { label: 'Услуга', exact: ['name_usl', 'услуга', 'наименование услуги', 'вид услуги'], part: [] },
  debt: { label: 'Сумма долга', exact: ['rest1', 'rest', 'сумма долга', 'долг', 'задолженность', 'сумма задолженности', 'остаток'], part: [] },
  penalty: { label: 'Пени', exact: ['итого пени1', 'итого пени', 'пени', 'сумма пени', 'сумма пеней', 'начислено пени'], part: [] },
};

// Реквизиты поставщика, которые могут лежать на листе «Справочник»
const REF_EXTRA = {
  inn: ['инн поставщика', 'инн'],
  kpp: ['кпп'],
  ogrn: ['огрн'],
  legal_address: ['юридический адрес', 'юр адрес', 'адрес поставщика', 'адрес гбу'],
  bank_name: ['банк', 'наименование банка'],
  bik: ['бик'],
  corr_account: ['кор счет', 'корр счет', 'корреспондентский счет', 'кор с', 'екс'],
  payment_account: ['расчетный счет', 'р с', 'транзитный счет', 'счет'],
  phone: ['телефон'],
  email: ['email', 'e mail', 'почта', 'электронная почта'],
};

const REGISTRY_KEYS = ['consumer', 'contract', 'kp', 'address', 'external_id', 'supplier', 'district', 'ao', 'email', 'phone', 'inn', 'status', 'period', 'service', 'debt', 'penalty'];
const REFERENCE_KEYS = ['district', 'supplier', 'ao'];

const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const clean = (v) => {
  if (isBlank(v)) return '';
  if (v instanceof Date) return formatDate(v);
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  return String(v).split(NBSP).join(' ').replace(/\s+/g, ' ').trim();
};
function formatDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

// Число из ячейки: «1 234,56», «1234.56», «1,234.56», «1 234,56 руб.», «₽ 100». null — значение не похоже на число.
// «1,234» без точки остаётся 1.234 (русская запись): запятая считается разделителем тысяч только вместе с десятичной точкой.
function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (isBlank(v)) return null;
  let s = String(v).split(NBSP).join('').replace(/[\s\u202F]/g, '').replace(/^₽|(?:руб(?:\.|лей|ля|ль)?|р\.?|₽|rub)$/i, '');
  s = /^[+-]?\d{1,3}(?:,\d{3})+\.\d+$/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : null;
}
function toNumber(v) { const n = parseNumber(v); return n === null ? 0 : n; }

// Оценка соответствия заголовка полю: 0 — нет
function scoreHeader(header, def) {
  const h = normHeader(header);
  if (!h) return 0;
  if (def.exact.includes(h)) return 100;
  if (def.weak && def.weak.includes(h)) return 40;
  for (const p of def.part || []) if (h.includes(p)) return 60;
  return 0;
}

// Подбор столбцов: каждому полю — лучший свободный столбец
function detectColumns(headers, keys = REGISTRY_KEYS) {
  const cand = [];
  keys.forEach((key) => {
    headers.forEach((h, col) => {
      const s = scoreHeader(h, FIELDS[key]);
      if (s) cand.push({ key, col, s });
    });
  });
  cand.sort((a, b) => b.s - a.s || a.col - b.col);
  const mapping = {};
  const usedCols = new Set();
  for (const c of cand) {
    if (mapping[c.key] !== undefined || usedCols.has(c.col)) continue;
    mapping[c.key] = c.col;
    usedCols.add(c.col);
  }
  return mapping;
}

// Строка заголовков: среди первых 30 строк — с максимумом распознанных полей
function findHeaderRow(rows, keys = REGISTRY_KEYS) {
  let best = { row: 0, count: 0 };
  const limit = Math.min(rows.length, 30);
  for (let r = 0; r < limit; r++) {
    const m = detectColumns((rows[r] || []).map(clean), keys);
    const count = Object.keys(m).length;
    if (count > best.count) best = { row: r, count };
  }
  return best;
}

function looksLikeAddress(s) {
  return /(^|[\s,])(ул\.?|улица|шоссе|ш\.|пр-т|проспект|пер\.|переулок|б-р|бульвар|наб\.|проезд|пл\.|дом|д\.|корп|корпус|стр\.|кв\.)(\s|$|,|\d)/i.test(s) ||
    /\b\d+[а-я]?,\s*(корпус|к\.|стр)/i.test(s);
}

// Эвристика: в столбце «поставщик» стоят адреса, а не организации
function addressShare(values) {
  const vals = values.map(clean).filter(Boolean);
  if (!vals.length) return 0;
  return vals.filter(looksLikeAddress).length / vals.length;
}

function columnValues(rows, startRow, col) {
  const out = [];
  for (let r = startRow; r < rows.length; r++) out.push((rows[r] || [])[col]);
  return out;
}

const SHEET_REFERENCE_NAME = /справочник|поставщик|гбу|реквизит|упр.*организ/i;

// Анализ одного листа
function analyzeSheet(sheet) {
  const rows = sheet.rows || [];
  const regHdr = findHeaderRow(rows, REGISTRY_KEYS);
  const registryMap = detectColumns((rows[regHdr.row] || []).map(clean), REGISTRY_KEYS);
  const refHdr = findHeaderRow(rows, REFERENCE_KEYS);
  const referenceMap = detectColumns((rows[refHdr.row] || []).map(clean), REFERENCE_KEYS);

  const dataRows = Math.max(0, rows.length - regHdr.row - 1);
  const isRegistry = registryMap.consumer !== undefined && (registryMap.contract !== undefined || registryMap.kp !== undefined);
  const nameHint = SHEET_REFERENCE_NAME.test(sheet.name || '');
  const isReference = referenceMap.supplier !== undefined && referenceMap.district !== undefined && !isRegistry
    || (nameHint && referenceMap.supplier !== undefined);

  return {
    name: sheet.name,
    rowCount: rows.length,
    role: isReference ? 'reference' : isRegistry ? 'registry' : 'unknown',
    headerRow: isReference ? refHdr.row : regHdr.row,
    headers: (rows[isReference ? refHdr.row : regHdr.row] || []).map(clean),
    mapping: isReference ? referenceMap : registryMap,
    registryMapping: registryMap, registryHeaderRow: regHdr.row,
    referenceMapping: referenceMap, referenceHeaderRow: refHdr.row,
    dataRows,
  };
}

function analyzeWorkbook(sheets) {
  const list = sheets.map(analyzeSheet);
  // Если на листе справочника есть и район, и потребитель — это реестр. Выбираем лучшие листы.
  const registry = list.filter((s) => s.role === 'registry').sort((a, b) => b.dataRows - a.dataRows)[0] || null;
  const reference = list.find((s) => s.role === 'reference') || null;
  return { sheets: list, registrySheet: registry ? registry.name : null, referenceSheet: reference ? reference.name : null };
}

// ---------- построение плана ----------

const EXCLUDED_PREFIXES = ['департамент городского имущества'];

function cleanConsumerName(s) {
  return clean(s).replace(/^физическое лицо\s+/i, '').replace(/^физ\.\s*лицо\s+/i, '').trim();
}

function cleanSupplierName(s) {
  return clean(s);
}

const EMAIL_RE = /^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/;
function parseEmails(v) {
  const parts = String(v ?? '').split(NBSP).join(' ').replace(/mailto:/gi, '').split(/[;,\s]+/).map((x) => x.replace(/^[<"'=]+|[>"']+$/g, '').trim().toLowerCase()).filter(Boolean);
  const valid = [...new Set(parts.filter((p) => EMAIL_RE.test(p)))];
  const invalid = parts.filter((p) => !EMAIL_RE.test(p));
  return { valid, invalid };
}

const lc = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
// Потребитель в базе определяется только по имени, поэтому и в плане ключ — имя (ИНН лишь дополняет карточку).
const consumerKey = (name) => lc(name);
const distKey = (s) => normHeader(s);

/**
 * options: {
 *   registrySheet, referenceSheet,           // имена листов (по умолчанию — из анализа)
 *   mapping: { field: columnIndex|-1 },      // ручные переопределения столбцов реестра
 *   refMapping: { field: columnIndex|-1 },   // для справочника
 *   districtSupplier: { 'район': 'Название поставщика' },  // ручное сопоставление
 *   defaultSupplier: 'Название' | '',        // поставщик для всех строк без поставщика
 *   excludePrefixes: [..]
 * }
 */
function buildPlan(sheets, options = {}) {
  const analysis = analyzeWorkbook(sheets);
  const byName = new Map(sheets.map((s) => [s.name, s]));
  const warnings = [];
  const regName = options.registrySheet || analysis.registrySheet;
  if (!regName || !byName.has(regName)) {
    throw new Error('Не найден лист с реестром. Нужны столбцы: потребитель («Название организации» / «Наименование организации» / ФИО) и номер договора или КП.');
  }
  const regInfo = analysis.sheets.find((s) => s.name === regName);
  const regRows = byName.get(regName).rows;
  const headerRow = regInfo.registryHeaderRow;
  const mapping = { ...regInfo.registryMapping };
  for (const [k, v] of Object.entries(options.mapping || {})) {
    if (v === -1 || v === null || v === '') delete mapping[k]; else mapping[k] = Number(v);
  }
  if (mapping.consumer === undefined) throw new Error('Не указан столбец потребителя. Выберите его вручную в списке соответствия столбцов.');
  if (mapping.contract === undefined && mapping.kp === undefined) throw new Error('Не указан столбец с номером договора или КП.');

  // --- справочник: район -> поставщик ---
  const refName = options.referenceSheet === null ? null : (options.referenceSheet || analysis.referenceSheet);
  const refMap = new Map();
  const refSuppliers = [];
  let refInfo = null;
  if (refName && byName.has(refName)) {
    const ri = analysis.sheets.find((s) => s.name === refName);
    const rrows = byName.get(refName).rows;
    const rh = ri.referenceHeaderRow;
    const rm = { ...ri.referenceMapping };
    for (const [k, v] of Object.entries(options.refMapping || {})) {
      if (v === -1 || v === null || v === '') delete rm[k]; else rm[k] = Number(v);
    }
    const headers = (rrows[rh] || []).map(clean);
    const extra = {};
    headers.forEach((h, col) => {
      const nh = normHeader(h);
      for (const [key, names] of Object.entries(REF_EXTRA)) {
        if (extra[key] === undefined && names.includes(nh) && col !== rm.supplier && col !== rm.district && col !== rm.ao) extra[key] = col;
      }
    });
    if (rm.supplier === undefined) {
      warnings.push({ level: 'error', text: `На листе «${refName}» не найден столбец поставщика (NAME_GBU / Поставщик / ГБУ).` });
    } else {
      const share = addressShare(columnValues(rrows, rh + 1, rm.supplier));
      if (share > 0.5) {
        warnings.push({ level: 'error', text: `На листе «${refName}» в столбце «${headers[rm.supplier]}» преобладают адреса, а не названия организаций. Выберите другой столбец поставщика.` });
      }
      for (let r = rh + 1; r < rrows.length; r++) {
        const row = rrows[r] || [];
        const sup = cleanSupplierName(row[rm.supplier]);
        if (!sup) continue;
        const district = rm.district !== undefined ? clean(row[rm.district]) : '';
        const rec = { name: sup, district, ao: rm.ao !== undefined ? clean(row[rm.ao]) : '' };
        for (const [k, col] of Object.entries(extra)) rec[k] = clean(row[col]);
        refSuppliers.push(rec);
        const dk = distKey(district);
        if (dk && !refMap.has(dk)) refMap.set(dk, rec);
      }
      refInfo = { sheet: refName, rows: refSuppliers.length, mapping: rm, headers };
    }
  }

  const manual = {};
  for (const [d, s] of Object.entries(options.districtSupplier || {})) if (clean(s)) manual[distKey(d)] = clean(s);
  const defaultSupplier = clean(options.defaultSupplier);
  const exclude = (options.excludePrefixes || EXCLUDED_PREFIXES).map(lc);

  // --- проход по строкам реестра ---
  const get = (row, key) => (mapping[key] === undefined ? undefined : row[mapping[key]]);
  const suppliers = new Map();   // lc(name) -> {name, ao, districts:Set, source, requisites}
  const consumers = new Map();   // key -> {...}
  const contracts = new Map();   // key -> {...}
  const unresolved = new Map();  // district -> count
  const skipped = [];
  let rowsTotal = 0, rowsUsed = 0, noSupplierRows = 0, excluded = 0, dupLines = 0, badEmails = 0, badNumbers = 0;
  const badNumberRows = [];
  const seenLine = new Set();

  const addSupplier = (name, source, district, rec) => {
    const k = lc(name);
    let s = suppliers.get(k);
    if (!s) { s = { name, ao: '', districts: new Set(), source, requisites: {} }; suppliers.set(k, s); }
    if (district) s.districts.add(district);
    if (rec) {
      if (rec.ao && !s.ao) s.ao = rec.ao;
      for (const f of Object.keys(REF_EXTRA)) if (rec[f] && !s.requisites[f]) s.requisites[f] = rec[f];
    }
    return s;
  };

  for (let r = headerRow + 1; r < regRows.length; r++) {
    const row = regRows[r] || [];
    if (row.every(isBlank)) continue;
    rowsTotal++;
    const rowNo = r + 1;
    const name = cleanConsumerName(get(row, 'consumer'));
    if (!name) { skipped.push({ row: rowNo, reason: 'пустое наименование потребителя' }); continue; }
    // \b в JS не видит границу слова у кириллицы, поэтому «Итого по реестру» раньше не отсекалось
    if (/^итого(?![а-яё])/i.test(name)) { skipped.push({ row: rowNo, reason: 'итоговая строка' }); continue; }
    if (exclude.some((p) => lc(name).startsWith(p))) { excluded++; skipped.push({ row: rowNo, reason: 'исключено правилом (Департамент городского имущества)' }); continue; }

    const contractNo = clean(get(row, 'contract'));
    const kp = clean(get(row, 'kp'));
    const extId = clean(get(row, 'external_id'));
    if (!contractNo && !kp) { skipped.push({ row: rowNo, reason: 'нет номера договора и КП' }); continue; }

    const district = clean(get(row, 'district'));
    // Определение поставщика: столбец в реестре -> справочник по району -> ручное -> по умолчанию
    let supName = cleanSupplierName(get(row, 'supplier'));
    let source = 'column';
    let supRec = null;
    if (!supName && district && refMap.has(distKey(district))) { supRec = refMap.get(distKey(district)); supName = supRec.name; source = 'reference'; }
    if (!supName && manual[distKey(district)]) { supName = manual[distKey(district)]; source = 'manual'; }
    if (!supName && defaultSupplier) { supName = defaultSupplier; source = 'manual'; }
    if (!supName) {
      noSupplierRows++;
      const dk = district || '(район не указан)';
      unresolved.set(dk, (unresolved.get(dk) || 0) + 1);
      skipped.push({ row: rowNo, reason: 'не определён поставщик' });
      continue;
    }
    const sup = addSupplier(supName, source, district, supRec);

    const inn = clean(get(row, 'inn'));
    const ckey = consumerKey(name, inn);
    let cons = consumers.get(ckey);
    if (!cons) { cons = { key: ckey, name, inn, emails: new Set(), phone: '' }; consumers.set(ckey, cons); }
    if (!cons.inn && inn) cons.inn = inn;
    const em = parseEmails(get(row, 'email'));
    em.valid.forEach((e) => cons.emails.add(e));
    if (em.invalid.length) { badEmails++; if (warnings.length < 200) warnings.push({ level: 'warn', row: rowNo, text: `Строка ${rowNo}: некорректный email «${em.invalid.join(' ')}» пропущен.` }); }
    if (!cons.phone) cons.phone = clean(get(row, 'phone'));

    const address = clean(get(row, 'address'));
    const ctKey = [lc(sup.name), ckey, lc(contractNo), lc(kp), lc(extId)].join('\u0001');
    let ct = contracts.get(ctKey);
    if (!ct) {
      ct = { key: ctKey, supplier: sup.name, consumerKey: ckey, consumer: name, contract_number: contractNo, kp_number: kp, external_id: extId, premises_address: address, status: clean(get(row, 'status')), lines: [], debt: 0, penalty: 0 };
      contracts.set(ctKey, ct);
    }
    if (!ct.premises_address && address) ct.premises_address = address;

    const rawDebt = get(row, 'debt'), rawPenalty = get(row, 'penalty');
    // нечисловое значение суммы раньше молча превращалось в 0 — долг терялся без предупреждения
    if ((!isBlank(rawDebt) && parseNumber(rawDebt) === null) || (!isBlank(rawPenalty) && parseNumber(rawPenalty) === null)) { badNumbers++; if (badNumberRows.length < 5) badNumberRows.push(rowNo); }
    const line = { row: rowNo, period: clean(get(row, 'period')), service: clean(get(row, 'service')), debt: toNumber(rawDebt), penalty: toNumber(rawPenalty) };
    const lineSig = ctKey + '|' + line.period + '|' + line.service + '|' + line.debt + '|' + line.penalty;
    if (seenLine.has(lineSig)) dupLines++;
    seenLine.add(lineSig);
    if (mapping.debt !== undefined || mapping.penalty !== undefined || mapping.service !== undefined) ct.lines.push(line);
    ct.debt += line.debt;
    ct.penalty += line.penalty;
    rowsUsed++;
  }

  // Поставщики из справочника, которых нет в реестре, тоже сохраняем (с реквизитами)
  for (const rec of refSuppliers) addSupplier(rec.name, 'reference', rec.district, rec);

  // --- проверки качества ---
  if (consumers.size === 1 && rowsUsed > 5) {
    const only = [...consumers.values()][0].name;
    warnings.unshift({ level: 'error', text: `Во всех ${rowsUsed} строках потребитель один: «${only}». Скорее всего выбран не тот столбец — проверьте соответствие столбцов.` });
  }
  const consHeader = (regRows[headerRow] || [])[mapping.consumer];
  const consShare = addressShare([...consumers.values()].map((c) => c.name));
  if (consShare > 0.6 && consumers.size > 3) warnings.unshift({ level: 'error', text: `В столбце «${clean(consHeader)}» похоже на адреса, а не наименования потребителей.` });
  if (mapping.supplier !== undefined) {
    const share = addressShare([...suppliers.values()].map((s) => s.name));
    if (share > 0.5) warnings.unshift({ level: 'error', text: `В столбце поставщика преобладают адреса, а не организации. Выберите другой столбец.` });
  }
  if (noSupplierRows) warnings.unshift({ level: 'error', text: `Не определён поставщик для ${noSupplierRows} строк. Укажите поставщика для районов ниже или добавьте лист «Справочник».` });
  if (badNumbers) warnings.push({ level: 'warn', text: `Не удалось прочитать сумму долга или пени в ${badNumbers} строках (например, строки ${badNumberRows.join(', ')}): значение принято за 0. Проверьте формат ячеек.` });
  if (dupLines) warnings.push({ level: 'warn', text: `Найдено ${dupLines} полностью одинаковых строк услуг (период, услуга, суммы). Проверьте, нет ли дублей в файле.` });
  if (excluded) warnings.push({ level: 'info', text: `Исключено строк по правилу «Департамент городского имущества»: ${excluded}.` });
  const noEmail = [...consumers.values()].filter((c) => !c.emails.size).length;

  const consumersArr = [...consumers.values()].map((c) => ({ key: c.key, name: c.name, inn: c.inn, email: [...c.emails].join('; '), phone: c.phone }));
  const suppliersArr = [...suppliers.values()].map((s) => ({ name: s.name, ao: s.ao, districts: [...s.districts], source: s.source, requisites: s.requisites }));
  const contractsArr = [...contracts.values()].map((c) => ({ ...c, debt: round2(c.debt), penalty: round2(c.penalty), lines: c.lines.map((l) => ({ ...l })) }));

  return {
    analysis,
    registrySheet: regName,
    referenceSheet: refInfo ? refInfo.sheet : null,
    mapping, headers: (regRows[headerRow] || []).map(clean),
    refInfo,
    suppliers: suppliersArr, consumers: consumersArr, contracts: contractsArr,
    unresolvedDistricts: [...unresolved.entries()].map(([district, rows]) => ({ district, rows })),
    skipped, warnings,
    stats: {
      rowsTotal, rowsUsed, rowsSkipped: skipped.length, excluded, noSupplierRows,
      suppliers: suppliersArr.length, consumers: consumersArr.length, contracts: contractsArr.length,
      consumersWithoutEmail: noEmail, badEmails, badNumbers, duplicateLines: dupLines,
      debtTotal: round2(contractsArr.reduce((a, c) => a + c.debt, 0)),
      penaltyTotal: round2(contractsArr.reduce((a, c) => a + c.penalty, 0)),
    },
  };
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

module.exports = {
  FIELDS, REGISTRY_KEYS, REFERENCE_KEYS, normHeader, detectColumns, findHeaderRow, analyzeSheet, analyzeWorkbook,
  buildPlan, parseEmails, toNumber, parseNumber, addressShare, looksLikeAddress, cleanConsumerName, clean,
};
