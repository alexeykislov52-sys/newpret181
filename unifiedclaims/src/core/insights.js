'use strict';
// Аналитический центр (v1.7.0): чистая логика без БД и Electron — тестируется в Node.
// Вся аналитика строится на «таблице фактов»: одна строка = один договор с долгом (см. db/insights.js).

const C = require('./crm');

const EPS = 0.005;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const sum = (a, f = (x) => x) => a.reduce((s, x) => s + f(x), 0);

// ---------- классы размера долга ----------
const SIZE_CLASSES = [
  { id: 's0', title: 'до 10 тыс.', max: 10000 },
  { id: 's1', title: '10–50 тыс.', max: 50000 },
  { id: 's2', title: '50–200 тыс.', max: 200000 },
  { id: 's3', title: '200 тыс. – 1 млн', max: 1000000 },
  { id: 's4', title: 'свыше 1 млн', max: Infinity },
];
const sizeClass = (total) => SIZE_CLASSES.find((c) => total < c.max) || SIZE_CLASSES[SIZE_CLASSES.length - 1];

const CLAIM_STATES = {
  none: 'Претензии нет', draft: 'Черновик / не подтверждена', ready: 'Подтверждена, не отправлена',
  sent: 'Направлена', delivered: 'Доставлена', bounced: 'Не доставлена',
};
const TRENDS = { new: 'Новый должник', grew: 'Долг вырос', fell: 'Долг снизился', same: 'Без изменений', na: 'Нет сравнения' };
const LIMITATION = { ok: 'Давность в норме', warn: 'Давность близко', expired: 'Давность истекла', unknown: 'Период не указан' };
const LEVELS = { high: 'Высокий', medium: 'Средний', low: 'Низкий', none: 'Нет дела' };

// ---------- Парето / ABC ----------
/** Классы A (до 80 % суммы), B (до 95 %), C (остальные). Должник, пересекающий границу, остаётся в более высоком классе. */
function pareto(items, valueKey = 'total', { a = 0.8, b = 0.95 } = {}) {
  const rows = items.filter((x) => x[valueKey] > EPS).sort((p, q) => q[valueKey] - p[valueKey]);
  const total = sum(rows, (r) => r[valueKey]);
  let acc = 0;
  const out = rows.map((r, i) => {
    const before = total ? acc / total : 0;
    acc += r[valueKey];
    return { ...r, rank: i + 1, share: total ? r[valueKey] / total : 0, cum: total ? acc / total : 0, cls: before < a ? 'A' : before < b ? 'B' : 'C' };
  });
  const classes = ['A', 'B', 'C'].map((cls) => {
    const part = out.filter((r) => r.cls === cls);
    return { cls, count: part.length, total: round2(sum(part, (r) => r[valueKey])), share: total ? sum(part, (r) => r[valueKey]) / total : 0, countShare: out.length ? part.length / out.length : 0 };
  });
  return { total: round2(total), count: out.length, rows: out, classes };
}

/** Концентрация: доли топ-1/5/10 и индекс Херфиндаля–Хиршмана (0–10000), Джини (0–1). */
function concentration(values) {
  const v = values.filter((x) => x > EPS).sort((a, b) => b - a);
  const total = sum(v);
  if (!v.length || !total) return { n: 0, top1: 0, top5: 0, top10: 0, hhi: 0, gini: 0 };
  const share = (k) => sum(v.slice(0, k)) / total;
  const hhi = sum(v, (x) => (x / total) * (x / total)) * 10000;
  const asc = [...v].reverse();
  let cum = 0;
  for (let i = 0; i < asc.length; i++) cum += (i + 1) * asc[i];
  const gini = (2 * cum) / (asc.length * total) - (asc.length + 1) / asc.length;
  return { n: v.length, top1: share(1), top5: share(5), top10: share(10), hhi: Math.round(hhi), gini: Math.max(0, Math.min(1, gini)) };
}

// ---------- статистика ----------
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quantile = (a, q) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const p = (s.length - 1) * q; const lo = Math.floor(p), hi = Math.ceil(p); return s[lo] + (s[hi] - s[lo]) * (p - lo); };

/** Робастные выбросы (медиана и MAD, порог 3.5; при нулевом MAD — по межквартильному размаху). Возвращает индексы. */
function outliers(values, { threshold = 3.5, minN = 6 } = {}) {
  if (values.length < minN) return [];
  const med = median(values);
  const mad = median(values.map((x) => Math.abs(x - med)));
  const idx = [];
  if (mad > 0) values.forEach((x, i) => { if (Math.abs((0.6745 * (x - med)) / mad) > threshold && x > med) idx.push(i); });
  else {
    const q1 = quantile(values, 0.25), q3 = quantile(values, 0.75), iqr = q3 - q1;
    if (iqr > 0) values.forEach((x, i) => { if (x > q3 + 3 * iqr) idx.push(i); });
  }
  return idx;
}

// ---------- прогноз ----------
/** МНК по реальной оси времени (дни). Возвращает наклон в единицах за 30 дней. */
function linearTrend(points) {
  const n = points.length;
  if (n < 2) return { slope30: 0, r2: 0 };
  const mx = sum(points, (p) => p.t) / n, my = sum(points, (p) => p.y) / n;
  const sxx = sum(points, (p) => (p.t - mx) ** 2), sxy = sum(points, (p) => (p.t - mx) * (p.y - my));
  if (!sxx) return { slope30: 0, r2: 0 };
  const slope = sxy / sxx, icpt = my - slope * mx;
  const ssTot = sum(points, (p) => (p.y - my) ** 2), ssRes = sum(points, (p) => (p.y - (icpt + slope * p.t)) ** 2);
  return { slope30: slope * 30, r2: ssTot ? 1 - ssRes / ssTot : 1 };
}

/**
 * Прогноз ряда по выгрузкам: двойное экспоненциальное сглаживание Хольта (alpha и beta подбираются перебором
 * по ошибке прогноза «на шаг вперёд»), коридор — по стандартному отклонению остатков, растёт с горизонтом.
 * points: [{ date: 'YYYY-MM-DD', y }] по возрастанию даты. Шаг прогноза = медианный интервал между выгрузками.
 */
function forecast(points, horizon = 6) {
  const n = points.length;
  if (n < 2) return { ok: false, reason: 'need-two', n };
  const ts = points.map((p) => C.parseDate(p.date).getTime() / 86400000);
  const gaps = ts.slice(1).map((t, i) => Math.max(1, t - ts[i]));
  const step = Math.max(1, Math.round(median(gaps)));
  const ys = points.map((p) => p.y);
  const lin = linearTrend(points.map((p, i) => ({ t: ts[i], y: p.y })));
  const run = (alpha, beta) => {
    let level = ys[0], trend = ys[1] - ys[0], sse = 0; const fit = [ys[0]];
    for (let i = 1; i < n; i++) {
      const pred = level + trend; sse += (ys[i] - pred) ** 2; fit.push(pred);
      const nl = alpha * ys[i] + (1 - alpha) * (level + trend);
      trend = beta * (nl - level) + (1 - beta) * trend; level = nl;
    }
    return { level, trend, sse, fit };
  };
  let best = null;
  if (n >= 4) {
    for (let a = 0.2; a <= 0.95; a += 0.15) for (let b = 0.1; b <= 0.8; b += 0.1) { const r = run(a, b); if (!best || r.sse < best.sse) best = { ...r, alpha: a, beta: b }; }
  } else best = { ...run(0.8, 0.5), alpha: 0.8, beta: 0.5 };
  const dof = Math.max(1, n - 2);
  const sigma = Math.sqrt(best.sse / dof) || Math.abs(best.trend) * 0.1;
  const lastDate = C.parseDate(points[n - 1].date);
  const out = [];
  for (let h = 1; h <= horizon; h++) {
    const y = Math.max(0, best.level + h * best.trend);
    const band = 1.28 * sigma * Math.sqrt(h);              // ≈ 80 %-ный коридор
    out.push({ step: h, date: C.isoDay(new Date(lastDate.getFullYear(), lastDate.getMonth(), lastDate.getDate() + h * step)), y: round2(y), lo: round2(Math.max(0, y - band)), hi: round2(y + band) });
  }
  const lastY = ys[n - 1];
  return {
    ok: true, n, stepDays: step, method: n >= 4 ? 'Хольт (подбор параметров)' : 'Хольт (n<4, упрощённо)', alpha: best.alpha, beta: best.beta,
    fitted: best.fit.map(round2), forecast: out, sigma: round2(sigma), slope30: round2(lin.slope30), r2: round2(lin.r2),
    direction: out[out.length - 1].y > lastY * 1.02 ? 'up' : out[out.length - 1].y < lastY * 0.98 ? 'down' : 'flat',
    confidence: n >= 8 && lin.r2 > 0.6 ? 'high' : n >= 4 ? 'mid' : 'low',
  };
}

// ---------- сводные таблицы ----------
const monthOf = (iso) => (iso ? String(iso).slice(0, 7) : 'нет');

const DIMENSIONS = {
  ao: { title: 'АО', get: (f) => f.ao || 'Без АО' },
  district: { title: 'Район', get: (f) => f.district || 'Без района' },
  supplier: { title: 'Поставщик', get: (f) => f.supplier },
  service: { title: 'Услуга', get: (f) => f.service || 'Без услуги' },
  age: { title: 'Возраст долга', get: (f) => f.age_title, order: C.AGING_BUCKETS.map((b) => b.title) },
  size: { title: 'Размер долга', get: (f) => sizeClass(f.total).title, order: SIZE_CLASSES.map((b) => b.title) },
  claim_state: { title: 'Состояние претензии', get: (f) => CLAIM_STATES[f.claim_state] || f.claim_state, order: Object.values(CLAIM_STATES) },
  sent_month: { title: 'Месяц отправки претензии', get: (f) => monthOf(f.sent_at) },
  stage: { title: 'Стадия дела CRM', get: (f) => f.stage_title || 'Нет дела' },
  assignee: { title: 'Ответственный', get: (f) => f.assignee || (f.case_id ? 'Не назначен' : 'Нет дела') },
  level: { title: 'Приоритет', get: (f) => LEVELS[f.level] || 'Нет дела', order: Object.values(LEVELS) },
  trend: { title: 'Изменение с прошлой выгрузки', get: (f) => TRENDS[f.trend] || f.trend, order: Object.values(TRENDS) },
  limitation: { title: 'Исковая давность', get: (f) => LIMITATION[f.limitation] || f.limitation, order: Object.values(LIMITATION) },
  email: { title: 'Email', get: (f) => (f.has_email ? 'Есть Email' : 'Нет Email') },
  consumer: { title: 'Потребитель', get: (f) => f.consumer },
};

const newAcc = () => ({ total: 0, debt: 0, penalty: 0, contracts: 0, consumers: new Set(), ageW: 0, claimed: 0, delta: 0, deltaN: 0 });
const MEASURES = {
  total: { title: 'Долг + пени, ₽', fmt: 'money', val: (a) => a.total },
  debt: { title: 'Основной долг, ₽', fmt: 'money', val: (a) => a.debt },
  penalty: { title: 'Пени, ₽', fmt: 'money', val: (a) => a.penalty },
  debtors: { title: 'Должников', fmt: 'int', val: (a) => a.consumers.size },
  contracts: { title: 'Договоров', fmt: 'int', val: (a) => a.contracts },
  avg: { title: 'Средний долг на должника, ₽', fmt: 'money', val: (a) => (a.consumers.size ? a.total / a.consumers.size : 0) },
  penalty_share: { title: 'Доля пеней, %', fmt: 'pct', val: (a) => (a.total ? (a.penalty / a.total) * 100 : 0) },
  avg_age: { title: 'Средний возраст долга, дн.', fmt: 'int', val: (a) => (a.total ? a.ageW / a.total : 0) },
  coverage: { title: 'Охват претензиями, % суммы', fmt: 'pct', val: (a) => (a.total ? (a.claimed / a.total) * 100 : 0) },
  delta: { title: 'Изменение с прошлой выгрузки, ₽', fmt: 'delta', val: (a) => a.delta },
};
const isClaimed = (f) => f.claim_state === 'sent' || f.claim_state === 'delivered';

function accumulate(acc, f) {
  acc.total += f.total; acc.debt += f.debt; acc.penalty += f.penalty; acc.contracts++; acc.consumers.add(f.consumer_id);
  acc.ageW += f.age_days * f.total; if (isClaimed(f)) acc.claimed += f.total;
  if (f.delta !== null && f.delta !== undefined) { acc.delta += f.delta; acc.deltaN++; }
}

/**
 * Универсальная сводная таблица: строки × столбцы × показатель.
 * spec: { rows: dim, cols?: dim, measure, topN?: 15, sort?: 'value'|'name', filter?: { dim: [значения] } }
 */
function pivot(facts, spec = {}) {
  const rowDim = DIMENSIONS[spec.rows] || DIMENSIONS.ao;
  const colDim = spec.cols && spec.cols !== spec.rows ? DIMENSIONS[spec.cols] : null;
  const measure = MEASURES[spec.measure] || MEASURES.total;
  const topN = Math.max(1, Math.min(200, Number(spec.topN) || 15));
  let data = facts;
  for (const [dim, vals] of Object.entries(spec.filter || {})) {
    const d = DIMENSIONS[dim]; if (!d || !Array.isArray(vals) || !vals.length) continue;
    data = data.filter((f) => vals.includes(d.get(f)));
  }
  const cells = new Map(), rowAcc = new Map(), colAcc = new Map(), grand = newAcc();
  for (const f of data) {
    const r = rowDim.get(f), c = colDim ? colDim.get(f) : '';
    const k = `${r}\u0001${c}`;
    if (!cells.has(k)) cells.set(k, newAcc());
    if (!rowAcc.has(r)) rowAcc.set(r, newAcc());
    if (colDim && !colAcc.has(c)) colAcc.set(c, newAcc());
    accumulate(cells.get(k), f); accumulate(rowAcc.get(r), f); if (colDim) accumulate(colAcc.get(c), f); accumulate(grand, f);
  }
  const orderOf = (dim, names) => {
    if (dim.order) return [...names].sort((a, b) => { const x = dim.order.indexOf(a), y = dim.order.indexOf(b); return (x < 0 ? 99 : x) - (y < 0 ? 99 : y); });
    return [...names].sort((a, b) => a.localeCompare(b, 'ru', { numeric: true }));
  };
  let rowKeys = [...rowAcc.keys()];
  const byValue = spec.sort !== 'name' && !rowDim.order;
  if (byValue) rowKeys.sort((a, b) => Math.abs(measure.val(rowAcc.get(b))) - Math.abs(measure.val(rowAcc.get(a))));
  else rowKeys = orderOf(rowDim, rowKeys);
  let hidden = 0;
  if (rowKeys.length > topN) { hidden = rowKeys.length - topN; rowKeys = rowKeys.slice(0, topN); }
  let colKeys = colDim ? [...colAcc.keys()] : [];
  if (colDim) {
    if (colDim.order) colKeys = orderOf(colDim, colKeys);
    else { colKeys.sort((a, b) => measure.val(colAcc.get(b)) - measure.val(colAcc.get(a))); if (colKeys.length > 8) colKeys = colKeys.slice(0, 8); }
  }
  const v = (a) => round2(measure.val(a));
  return {
    rowTitle: rowDim.title, colTitle: colDim ? colDim.title : '', measure: { id: spec.measure in MEASURES ? spec.measure : 'total', title: measure.title, fmt: measure.fmt },
    rowKeys, colKeys, hiddenRows: hidden, facts: data.length,
    rows: rowKeys.map((r) => ({ key: r, total: v(rowAcc.get(r)), share: grand.total ? rowAcc.get(r).total / grand.total : 0, cells: colKeys.map((c) => (cells.has(`${r}\u0001${c}`) ? v(cells.get(`${r}\u0001${c}`)) : 0)) })),
    colTotals: colKeys.map((c) => v(colAcc.get(c))), grand: v(grand),
  };
}

// ---------- что делать дальше ----------
/**
 * Правила «следующего лучшего действия». Каждое правило выбирает должников из таблицы фактов; на выходе — список действий
 * с суммой, числом должников, примерами и «адресом» в модуле, где действие выполняется.
 * facts группируются до уровня потребителя (дело CRM и e-mail относятся к потребителю, а не к договору).
 */
function groupByConsumer(facts) {
  const m = new Map();
  for (const f of facts) {
    const x = m.get(f.consumer_id);
    if (!x) { m.set(f.consumer_id, { ...f, total: f.total, debt: f.debt, penalty: f.penalty, contracts: 1, suppliers: new Set([f.supplier]), supplier_ids: new Set([f.supplier_id]), delta: f.delta, claim_ids: f.claim_id ? [f.claim_id] : [] }); continue; }
    x.total += f.total; x.debt += f.debt; x.penalty += f.penalty; x.contracts++; x.suppliers.add(f.supplier); x.supplier_ids.add(f.supplier_id);
    if (f.delta !== null && f.delta !== undefined) x.delta = (x.delta || 0) + f.delta;
    if (f.claim_id) x.claim_ids.push(f.claim_id);
    if (f.age_days > x.age_days) { x.age_days = f.age_days; x.age_title = f.age_title; x.oldest = f.oldest; }
    const rank = { none: 0, draft: 1, ready: 2, bounced: 3, sent: 4, delivered: 5 };
    if (rank[f.claim_state] > rank[x.claim_state]) { x.claim_state = f.claim_state; x.sent_at = f.sent_at; x.days_since_sent = f.days_since_sent; }
  }
  return [...m.values()].map((x) => ({ ...x, suppliers: [...x.suppliers].join(', '), supplier_ids: [...x.supplier_ids] }));
}

function buildActions(facts, { claimDays = 30, noContactDays = 14, now = new Date() } = {}) {
  const debtors = groupByConsumer(facts);
  const totals = debtors.map((d) => d.total);
  const big = Math.max(30000, quantile(totals, 0.75));
  const mk = (id, severity, title, why, pick, target, cta) => {
    const list = debtors.filter(pick).sort((a, b) => b.total - a.total);
    return { id, severity, title, why, count: list.length, amount: round2(sum(list, (d) => d.total)), target, cta, items: list.slice(0, 200).map((d) => ({ consumer_id: d.consumer_id, consumer: d.consumer, total: round2(d.total), suppliers: d.suppliers, note: '' })), _list: list };
  };
  const acts = [
    mk('expired_unpaid', 'high', 'Срок претензии истёк, долг не погашен', `Прошло ${claimDays}+ дней после направления претензии. Решите: рассрочка или передача юристам.`,
      (d) => (d.claim_state === 'sent' || d.claim_state === 'delivered') && d.days_since_sent !== null && d.days_since_sent >= claimDays && d.stage !== 'legal', { view: 'crm', ctx: { flag: 'claim_expired' } }, 'Открыть в CRM'),
    mk('limitation', 'high', 'Риск истечения исковой давности', 'Самый ранний период приближается к границе давности (оценка ориентировочная).',
      (d) => d.limitation === 'warn' || d.limitation === 'expired', { view: 'crm', ctx: { flag: 'limitation' } }, 'Открыть в CRM'),
    mk('grew_after_claim', 'high', 'Долг растёт после направленной претензии', 'Должник продолжает копить долг — претензия не дала эффекта.',
      (d) => (d.claim_state === 'sent' || d.claim_state === 'delivered') && d.delta !== null && d.delta !== undefined && d.delta > EPS, null, null),
    mk('no_claim_big', 'high', 'Крупные долги без направленной претензии', `Сумма не меньше ${Math.round(big).toLocaleString('ru-RU')} ₽, Email есть, претензия не направлена.`,
      (d) => d.total >= big && d.has_email && ['none', 'draft', 'ready'].includes(d.claim_state), { view: 'claims', ctx: { bulk: true } }, 'Создать претензии'),
    mk('ready_unsent', 'med', 'Претензии подтверждены, но не отправлены', 'Документы готовы — осталось отправить письма.',
      (d) => d.claim_state === 'ready', { view: 'claims', ctx: { status: 'approved' } }, 'Открыть претензии'),
    mk('bounced', 'med', 'Письмо не доставлено', 'Нужно уточнить адрес электронной почты или направить иным способом.',
      (d) => d.claim_state === 'bounced', { view: 'mail', ctx: {} }, 'Открыть Outlook'),
    mk('broken', 'med', 'Нарушены обещания или график рассрочки', 'Должник не выполнил договорённость.',
      (d) => d.broken_promises > 0, { view: 'crm', ctx: { flag: 'broken' } }, 'Открыть в CRM'),
    mk('no_email', 'med', 'Есть долг, но нет Email', 'Претензию в Outlook отправить нельзя — заполните контакты.',
      (d) => !d.has_email && d.total >= 5000, { view: 'consumers', ctx: { email: 'missing', debt: 'debt' } }, 'Открыть потребителей'),
    mk('no_case', 'low', 'Должник без дела в CRM', 'Нет ответственного, задач и контроля сроков.',
      (d) => !d.case_id, { view: 'crm', ctx: { sync: true } }, 'Открыть CRM'),
    mk('stale', 'low', 'Нет активности по делу', `Нет контактов и действий ${noContactDays}+ дней.`,
      (d) => d.case_id && d.stage !== 'legal' && d.last_activity_days !== null && d.last_activity_days >= noContactDays * 2, { view: 'crm', ctx: {} }, 'Открыть в CRM'),
  ];
  const sevRank = { high: 0, med: 1, low: 2 };
  return acts.filter((a) => a.count > 0).sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || b.amount - a.amount).map(({ _list, ...a }) => a);
}

module.exports = {
  EPS, round2, median, quantile, SIZE_CLASSES, sizeClass, CLAIM_STATES, TRENDS, LIMITATION, LEVELS,
  pareto, concentration, outliers, linearTrend, forecast, DIMENSIONS, MEASURES, pivot, groupByConsumer, buildActions,
};
