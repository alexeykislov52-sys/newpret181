'use strict';
// Аналитический центр и сквозные связи модулей (v1.7.0).
// Миксин AppDatabase: всё строится на единой «таблице фактов» (договор с долгом + претензия + отправка + дело CRM + динамика),
// поэтому цифры в разных разделах всегда согласованы.

const C = require('./../core/crm');
const I = require('./../core/insights');

const round2 = I.round2;
const EPS = I.EPS;
const lc = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
const sum = (a, f = (x) => x) => a.reduce((s, x) => s + f(x), 0);
const pct = (a, b) => (b ? round2((a / b) * 100) : null);

function guard(db, fn, fallback = null) { try { return fn(); } catch (e) { try { db.audit('insights', 0, 'error', String(e.message).slice(0, 300)); } catch { /* журнал не критичен */ } return fallback; } }

module.exports = {
  /**
   * Таблица фактов: по одной строке на договор с задолженностью.
   * Фильтры: ao, district, supplierId, consumerId, assignee, baseBatch (выгрузка для сравнения; по умолчанию — предыдущая).
   */
  insFacts(f = {}, now = new Date()) {
    const where = ['ct.debt+ct.penalty > 0.005'], args = [];
    if (f.ao !== undefined && f.ao !== null && f.ao !== '') { where.push("trim(coalesce(s.ao,''))=?"); args.push(f.ao === '__none__' ? '' : String(f.ao)); }
    if (f.supplierId) { where.push('ct.supplier_id=?'); args.push(Number(f.supplierId)); }
    if (f.consumerId) { where.push('ct.consumer_id=?'); args.push(Number(f.consumerId)); }
    if (f.district) { where.push('ct.supplier_id IN (SELECT supplier_id FROM supplier_districts WHERE district=?)'); args.push(String(f.district)); }
    const rows = this.db.prepare(`SELECT ct.id contract_id, ct.consumer_id, c.full_name consumer, trim(coalesce(c.email,'')) email, ct.supplier_id, s.name supplier,
        trim(coalesce(s.ao,'')) ao, ct.contract_number, ct.kp_number, ct.debt, ct.penalty,
        (SELECT group_concat(d.district, ', ') FROM supplier_districts d WHERE d.supplier_id=ct.supplier_id) district
      FROM contracts ct JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id WHERE ${where.join(' AND ')}`).all(...args);
    if (!rows.length) return [];

    const today = C.isoDay(now);
    const cfg = this.crmCfg();

    // строки долга → самый ранний период и основная услуга
    const lines = new Map();
    for (const r of this.db.prepare('SELECT contract_id, period, service_name, debt, penalty FROM debt_lines WHERE debt+penalty>0').all()) {
      if (!lines.has(r.contract_id)) lines.set(r.contract_id, []);
      lines.get(r.contract_id).push(r);
    }
    // претензии: для договора берём самую «продвинутую»
    const rank = { delivered: 5, sent: 4, bounced: 3, ready: 2, draft: 1, none: 0 };
    const claimByContract = new Map();
    for (const cl of this.db.prepare(`SELECT cl.id, cl.contract_id, cl.status,
        (SELECT min(se.created_at) FROM sends se WHERE se.claim_id=cl.id AND se.status IN ('sent','queued','delivered')) sent_at,
        (SELECT se.status FROM sends se WHERE se.claim_id=cl.id ORDER BY se.id DESC LIMIT 1) send_status FROM claims cl ORDER BY cl.id`).all()) {
      let state = 'none';
      if (cl.status === 'sent') state = cl.send_status === 'delivered' ? 'delivered' : 'sent';
      else if (cl.send_status === 'failed') state = 'bounced';
      else if (cl.status === 'approved') state = 'ready';
      else state = 'draft';
      const cur = claimByContract.get(cl.contract_id);
      if (!cur || rank[state] > rank[cur.state] || (rank[state] === rank[cur.state] && cl.id > cur.id)) claimByContract.set(cl.contract_id, { id: cl.id, state, sent_at: cl.sent_at });
    }
    // открытые дела CRM по потребителям
    const cases = new Map();
    for (const cs of guard(this, () => this._crmLoad({ now }), [])) cases.set(cs.consumer_id, cs);
    // предыдущая выгрузка для сравнения
    const batches = this.analyticsBatches();
    const baseId = Number(f.baseBatch) || (batches[1] && batches[1].id) || 0;
    const prev = new Map();
    if (baseId && batches.length > 1) for (const r of this.db.prepare('SELECT contract_id, debt+penalty t FROM contract_snapshots WHERE batch_id=? AND contract_id IS NOT NULL').all(baseId)) prev.set(r.contract_id, r.t);

    let facts = rows.map((r) => {
      const ls = lines.get(r.contract_id) || [];
      const oldest = C.oldestPeriod(ls.map((l) => l.period));
      const ageDays = C.debtAgeDays(oldest, now);
      const bucket = C.agingBucket(ageDays);
      const svc = new Map();
      for (const l of ls) svc.set(l.service_name || '', (svc.get(l.service_name || '') || 0) + l.debt + l.penalty);
      const service = [...svc.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]).find(Boolean) || '';
      const lim = C.limitationInfo(oldest, now, cfg);
      const cl = claimByContract.get(r.contract_id) || { id: null, state: 'none', sent_at: null };
      const cs = cases.get(r.consumer_id);
      const total = round2(r.debt + r.penalty);
      const known = baseId && batches.length > 1;
      const p = prev.get(r.contract_id);
      const delta = known ? round2(total - (p || 0)) : null;
      const trend = !known ? 'na' : p === undefined ? 'new' : Math.abs(delta) <= EPS ? 'same' : delta > 0 ? 'grew' : 'fell';
      const sentIso = cl.sent_at ? C.isoDay(C.parseDate(cl.sent_at)) : '';
      return {
        contract_id: r.contract_id, consumer_id: r.consumer_id, consumer: r.consumer, supplier_id: r.supplier_id, supplier: r.supplier, ao: r.ao, district: r.district || '',
        contract: `${r.contract_number || '—'} / ${r.kp_number || '—'}`, service, debt: round2(r.debt), penalty: round2(r.penalty), total,
        oldest, age_days: ageDays, age_bucket: bucket.id, age_title: bucket.title, limitation: lim.status, limitation_days_left: lim.daysLeft,
        claim_id: cl.id, claim_state: cl.state, sent_at: cl.sent_at || '', sent_day: sentIso, days_since_sent: sentIso ? C.daysBetween(sentIso, today) : null,
        case_id: cs ? cs.id : null, stage: cs ? cs.stage : '', stage_title: cs ? (C.STAGE_TITLE[cs.stage] || cs.stage) : '', assignee: cs ? cs.assignee : '',
        score: cs ? cs.score : null, level: cs ? cs.level : 'none', overdue_tasks: cs ? cs.overdue_tasks : 0, broken_promises: cs ? cs.broken_promises : 0,
        last_activity_days: cs && cs.last_activity_at ? C.daysBetween(C.isoDay(C.parseDate(cs.last_activity_at)), today) : null,
        has_email: !!r.email, prev_total: known ? round2(p || 0) : null, delta, trend,
      };
    });
    if (f.assignee) facts = facts.filter((x) => (f.assignee === '__none__' ? !x.assignee : x.assignee === f.assignee));
    return facts;
  },

  // ---------- сводка ----------
  insightsOverview(f = {}, now = new Date()) {
    const facts = this.insFacts(f, now);
    const debtors = I.groupByConsumer(facts);
    const total = round2(sum(facts, (x) => x.total)), debt = round2(sum(facts, (x) => x.debt)), penalty = round2(sum(facts, (x) => x.penalty));
    const par = I.pareto(debtors.map((d) => ({ consumer_id: d.consumer_id, consumer: d.consumer, total: d.total, suppliers: d.suppliers })));
    const conc = I.concentration(debtors.map((d) => d.total));
    const aging = C.AGING_BUCKETS.map((b) => { const part = facts.filter((x) => x.age_bucket === b.id); return { id: b.id, title: b.title, total: round2(sum(part, (x) => x.total)), debtors: new Set(part.map((x) => x.consumer_id)).size, share: total ? sum(part, (x) => x.total) / total : 0 }; });
    const st = (pred) => { const part = debtors.filter(pred); return { count: part.length, amount: round2(sum(part, (d) => d.total)) }; };
    const funnel = [
      { id: 'all', title: 'Должников всего', ...st(() => true) },
      { id: 'email', title: 'Есть Email', ...st((d) => d.has_email) },
      { id: 'claim', title: 'Претензия подготовлена', ...st((d) => d.claim_state !== 'none') },
      { id: 'sent', title: 'Претензия направлена', ...st((d) => d.claim_state === 'sent' || d.claim_state === 'delivered') },
      { id: 'delivered', title: 'Доставлена', ...st((d) => d.claim_state === 'delivered') },
      { id: 'work', title: 'Идёт работа (переговоры, рассрочка)', ...st((d) => d.stage === 'negotiation') },
      { id: 'legal', title: 'Передано юристам', ...st((d) => d.stage === 'legal') },
    ];
    const claimed = sum(facts.filter((x) => x.claim_state === 'sent' || x.claim_state === 'delivered'), (x) => x.total);
    const batches = this.analyticsBatches();
    const cmp = batches.length > 1 ? guard(this, () => this.analyticsCompare({ ao: f.ao, district: f.district, supplierId: f.supplierId }), null) : null;
    const movement = cmp && cmp.ok ? { from: cmp.from, to: cmp.to, counts: cmp.summary.counts, amounts: cmp.summary.amounts, delta: cmp.summary.delta } : null;
    const levels = { high: 0, medium: 0, low: 0, none: 0 };
    for (const d of debtors) levels[d.level] = (levels[d.level] || 0) + 1;
    return {
      kpi: {
        total, debt, penalty, penaltyShare: total ? penalty / total : 0, debtors: debtors.length, contracts: facts.length,
        avg: debtors.length ? round2(total / debtors.length) : 0, median: round2(I.median(debtors.map((d) => d.total))),
        coverage: total ? claimed / total : 0, avgAge: total ? Math.round(sum(facts, (x) => x.age_days * x.total) / total) : 0,
        overYear: total ? sum(facts.filter((x) => x.age_bucket === 'b4'), (x) => x.total) / total : 0,
        noEmail: debtors.filter((d) => !d.has_email).length, noCase: debtors.filter((d) => !d.case_id).length,
      },
      concentration: conc, pareto: { total: par.total, count: par.count, classes: par.classes, top: par.rows.slice(0, 15).map((r) => ({ consumer_id: r.consumer_id, consumer: r.consumer, total: round2(r.total), share: r.share, cum: r.cum, cls: r.cls, suppliers: r.suppliers })) },
      aging, funnel, movement, levels, batch: batches[0] || null, batchesCount: batches.length,
    };
  },

  // ---------- конструктор сводных таблиц ----------
  insightsPivot(f = {}, spec = {}) {
    return { ...I.pivot(this.insFacts(f), spec) };
  },
  insightsMeta() {
    return {
      dimensions: Object.entries(I.DIMENSIONS).map(([id, d]) => ({ id, title: d.title })),
      measures: Object.entries(I.MEASURES).map(([id, m]) => ({ id, title: m.title, fmt: m.fmt })),
      claimStates: I.CLAIM_STATES,
    };
  },
  /** Детализация ячейки/строки сводной таблицы: должники, попавшие в выбранный срез. */
  insightsDrill(f = {}, spec = {}) {
    const facts = this.insFacts(f);
    const rowDim = I.DIMENSIONS[spec.rows], colDim = spec.cols ? I.DIMENSIONS[spec.cols] : null;
    const part = facts.filter((x) => (!rowDim || spec.rowKey === undefined || rowDim.get(x) === spec.rowKey) && (!colDim || spec.colKey === undefined || colDim.get(x) === spec.colKey));
    const debtors = I.groupByConsumer(part).sort((a, b) => b.total - a.total);
    return { count: debtors.length, total: round2(sum(debtors, (d) => d.total)), rows: debtors.slice(0, 300).map((d) => ({ consumer_id: d.consumer_id, consumer: d.consumer, suppliers: d.suppliers, total: round2(d.total), debt: round2(d.debt), penalty: round2(d.penalty), age_days: d.age_days, claim_state: d.claim_state, stage_title: d.stage_title, assignee: d.assignee })) };
  },

  // ---------- поток долга между двумя выгрузками (водопад) ----------
  insightsFlow(f = {}) {
    const r = this.analyticsCompare({ ao: f.ao, district: f.district, supplierId: f.supplierId, fromBatch: f.fromBatch, toBatch: f.toBatch });
    if (!r.ok) return { ok: false, reason: r.reason, batches: r.batches };
    const s = r.summary, a = s.amounts;
    const opening = s.from.total, closing = s.to.total;
    const ids = this._nameMap('consumers', 'full_name');
    const idOf = (n) => ids.get(lc(n)) || null;
    const mv = (rows) => rows.slice(0, 12).map((x) => ({ consumer_id: idOf(x.consumer_name), consumer: x.consumer_name, ao: x.ao, delta: x.delta_total, from: x.total_from, to: x.total_to, status: x.status }));
    const growers = r.rows.filter((x) => x.delta_total > EPS).sort((p, q) => q.delta_total - p.delta_total);
    const payers = r.rows.filter((x) => x.delta_total < -EPS).sort((p, q) => p.delta_total - q.delta_total);
    const collected = round2(-(a.fell + a.repaid));
    return {
      ok: true, from: r.from, to: r.to, batches: r.batches,
      steps: [
        { id: 'open', title: 'Было', value: opening, kind: 'total' }, { id: 'new', title: 'Новые должники', value: a.new, kind: 'up', count: s.counts.new },
        { id: 'grew', title: 'Рост долга', value: a.grew, kind: 'up', count: s.counts.grew }, { id: 'fell', title: 'Частичные оплаты', value: a.fell, kind: 'down', count: s.counts.fell },
        { id: 'repaid', title: 'Полное погашение', value: a.repaid, kind: 'down', count: s.counts.repaid }, { id: 'close', title: 'Стало', value: closing, kind: 'total' },
      ],
      check: Math.abs(round2(opening + a.new + a.grew + a.fell + a.repaid) - closing) < 0.02,
      collected, collectionRate: opening ? collected / opening : 0, inflow: round2(a.new + a.grew), net: round2(closing - opening),
      counts: s.counts, topGrowers: mv(growers), topPayers: mv(payers), byAo: r.byAo, bySupplier: r.bySupplier,
    };
  },

  // ---------- прогноз ----------
  insightsForecast(f = {}, { horizon = 6, now = new Date() } = {}) {
    const tr = this.analyticsTrend({ ao: f.ao, district: f.district, supplierId: f.supplierId });
    const pts = tr.points.map((p) => ({ date: String(p.imported_at).slice(0, 10), y: p.total, debtors: p.debtors, label: String(p.imported_at).slice(0, 10) }));
    if (pts.length < 2) return { ok: false, reason: 'need-two', points: pts };
    const fc = I.forecast(pts, horizon);
    const fd = I.forecast(pts.map((p) => ({ date: p.date, y: p.debtors })), horizon);
    // «конвейер»: претензии, по которым результат ещё не виден, и ожидаемый возврат по историческому эффекту
    const eff = guard(this, () => this.analyticsEffect({ ao: f.ao, district: f.district, supplierId: f.supplierId, windowDays: 30 }), null);
    let pipeline = null;
    if (eff) {
      const pending = eff.rows.filter((r) => r.outcome === 'pending');
      const rate = eff.summary.rate === null ? null : eff.summary.rate / 100;
      const pendSum = round2(sum(pending, (r) => r.total_before));
      pipeline = { pendingClaims: pending.length, pendingSum: pendSum, evaluated: eff.summary.evaluated, historicalRate: rate, expected: rate === null ? null : round2(pendSum * rate) };
    }
    return { ok: true, points: pts, forecast: fc, debtors: fd, pipeline, last: pts[pts.length - 1] };
  },

  // ---------- аномалии и качество данных ----------
  insightsAnomalies(f = {}) {
    const facts = this.insFacts(f);
    const debtors = I.groupByConsumer(facts);
    const out = [];
    // 1) аномальный рост долга относительно прошлой выгрузки
    const grown = debtors.filter((d) => d.delta !== null && d.delta !== undefined && d.delta > EPS);
    for (const i of I.outliers(grown.map((d) => d.delta), { minN: 6 })) {
      const d = grown[i];
      out.push({ type: 'growth', severity: 'high', consumer_id: d.consumer_id, consumer: d.consumer, value: round2(d.delta), message: `Долг вырос на ${C.fmtRub(d.delta)} ₽ — это резко выше типичного прироста` });
    }
    // 2) пени без основного долга или пени больше долга
    for (const x of facts) {
      if (x.debt <= EPS && x.penalty > EPS) out.push({ type: 'penalty_only', severity: 'med', consumer_id: x.consumer_id, consumer: x.consumer, value: x.penalty, message: `${x.contract}: есть пени ${C.fmtRub(x.penalty)} ₽ при нулевом основном долге — проверьте начисление` });
      else if (x.debt > EPS && x.penalty > x.debt) out.push({ type: 'penalty_gt_debt', severity: 'med', consumer_id: x.consumer_id, consumer: x.consumer, value: x.penalty, message: `${x.contract}: пени (${C.fmtRub(x.penalty)} ₽) превышают основной долг (${C.fmtRub(x.debt)} ₽)` });
    }
    const ratios = facts.filter((x) => x.debt > EPS && x.penalty <= x.debt).map((x) => ({ x, r: x.penalty / x.debt }));
    for (const i of I.outliers(ratios.map((q) => q.r), { minN: 10 })) {
      const { x, r } = ratios[i];
      if (r >= 0.3) out.push({ type: 'penalty_ratio', severity: 'low', consumer_id: x.consumer_id, consumer: x.consumer, value: x.penalty, message: `${x.contract}: доля пеней ${Math.round(r * 100)} % — заметно выше остальных договоров` });
    }
    // 3) крупные новые должники
    const p90 = I.quantile(debtors.map((d) => d.total), 0.9);
    for (const d of debtors) if (d.trend === 'new' && d.total >= Math.max(p90, 1)) out.push({ type: 'new_big', severity: 'med', consumer_id: d.consumer_id, consumer: d.consumer, value: round2(d.total), message: `Новый должник сразу с крупной суммой ${C.fmtRub(d.total)} ₽` });
    // 4) долг растёт после претензии
    for (const d of debtors) if ((d.claim_state === 'sent' || d.claim_state === 'delivered') && d.delta > EPS && d.days_since_sent !== null && d.days_since_sent >= 7) out.push({ type: 'grew_after_claim', severity: 'high', consumer_id: d.consumer_id, consumer: d.consumer, value: round2(d.delta), message: `После претензии (${d.days_since_sent} дн. назад) долг вырос на ${C.fmtRub(d.delta)} ₽` });
    // 5) качество данных
    const big = Math.max(30000, I.quantile(debtors.map((d) => d.total), 0.75));
    for (const d of debtors) if (!d.has_email && d.total >= big) out.push({ type: 'no_email_big', severity: 'med', consumer_id: d.consumer_id, consumer: d.consumer, value: round2(d.total), message: `Крупный долг ${C.fmtRub(d.total)} ₽, но нет Email — претензию не отправить` });
    for (const x of facts) if (!x.oldest) out.push({ type: 'no_period', severity: 'low', consumer_id: x.consumer_id, consumer: x.consumer, value: x.total, message: `${x.contract}: не указан период — давность и возраст долга не рассчитываются` });
    const rank = { high: 0, med: 1, low: 2 };
    out.sort((a, b) => rank[a.severity] - rank[b.severity] || b.value - a.value);
    const byType = {};
    for (const a of out) byType[a.type] = (byType[a.type] || 0) + 1;
    return { count: out.length, byType, items: out.slice(0, 400) };
  },

  // ---------- что делать дальше ----------
  insightsActions(f = {}, now = new Date()) {
    const cfg = this.crmCfg();
    return I.buildActions(this.insFacts(f, now), { claimDays: cfg.claim_days, noContactDays: cfg.no_contact_days, now });
  },

  // ---------- рейтинги ----------
  /** by: ao | supplier | assignee | template */
  insightsScorecard(f = {}, by = 'supplier', now = new Date()) {
    const facts = this.insFacts(f, now);
    const eff = guard(this, () => this.analyticsEffect({ ao: f.ao, district: f.district, supplierId: f.supplierId, windowDays: 30 }), null);
    const effRows = eff ? eff.rows : [];
    const mk = (name, part, extra = {}) => {
      const total = sum(part, (x) => x.total), debtSum = sum(part, (x) => x.debt), pen = sum(part, (x) => x.penalty);
      const claimed = sum(part.filter((x) => x.claim_state === 'sent' || x.claim_state === 'delivered'), (x) => x.total);
      const over = sum(part.filter((x) => x.age_bucket === 'b4'), (x) => x.total);
      const delta = sum(part.filter((x) => x.delta !== null), (x) => x.delta);
      const known = part.some((x) => x.delta !== null);
      const prevTotal = total - delta;
      const growth = known && delta > 0 ? Math.min(1, prevTotal > 0 ? (delta / prevTotal) * 5 : 1) : 0;
      const coverage = total ? claimed / total : 0;
      // индекс риска 0–100: давность долга, нет претензий, доля пеней, рост долга
      const risk = Math.round(100 * (0.35 * (total ? over / total : 0) + 0.25 * (1 - coverage) + 0.2 * Math.min(1, total ? (pen / total) * 2 : 0) + 0.2 * growth));
      return { name, total: round2(total), debt: round2(debtSum), penalty: round2(pen), debtors: new Set(part.map((x) => x.consumer_id)).size, contracts: part.length, avgAge: total ? Math.round(sum(part, (x) => x.age_days * x.total) / total) : 0, coverage, overYear: total ? over / total : 0, delta: known ? round2(delta) : null, risk, ...extra };
    };
    const group = (keyFn) => { const m = new Map(); for (const x of facts) { const k = keyFn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
    const grand = sum(facts, (x) => x.total);
    let rows = [];
    if (by === 'assignee') {
      const since = `${C.addDays(C.isoDay(now), -30)} 00:00:00`;
      const done = new Map(this.db.prepare("SELECT assignee a, count(*) n FROM crm_tasks WHERE status='done' AND done_at >= ? GROUP BY assignee").all(since).map((r) => [r.a || 'Не назначен', r.n]));
      const paid = new Map(this.db.prepare("SELECT cs.assignee a, coalesce(sum(a.amount),0) s FROM crm_activities a JOIN crm_cases cs ON cs.id=a.case_id WHERE a.kind='payment' AND a.created_at >= ? GROUP BY cs.assignee").all(since).map((r) => [r.a || 'Не назначен', r.s]));
      const contacts = new Map(this.db.prepare("SELECT cs.assignee a, count(*) n FROM crm_activities a JOIN crm_cases cs ON cs.id=a.case_id WHERE a.kind IN ('call','sms','email','visit','letter') AND a.created_at >= ? GROUP BY cs.assignee").all(since).map((r) => [r.a || 'Не назначен', r.n]));
      const prom = new Map();
      for (const r of this.db.prepare("SELECT cs.assignee a, p.status st, count(*) n FROM crm_promises p JOIN crm_cases cs ON cs.id=p.case_id WHERE p.status IN ('kept','broken') GROUP BY cs.assignee, p.status").all()) { const k = r.a || 'Не назначен'; const o = prom.get(k) || { kept: 0, broken: 0 }; o[r.st] = r.n; prom.set(k, o); }
      for (const [name, part] of group((x) => x.assignee || (x.case_id ? 'Не назначен' : null))) {
        if (name === null) continue;
        const pr = prom.get(name) || { kept: 0, broken: 0 };
        rows.push(mk(name, part, { tasksDone30: done.get(name) || 0, overdueTasks: sum(part, (x) => x.overdue_tasks), collected30: round2(paid.get(name) || 0), contacts30: contacts.get(name) || 0, promiseRate: pr.kept + pr.broken ? pr.kept / (pr.kept + pr.broken) : null, avgScore: Math.round(sum(part.filter((x) => x.score !== null), (x) => x.score) / Math.max(1, part.filter((x) => x.score !== null).length)) }));
      }
    } else if (by === 'template') {
      const tplOf = new Map();
      const nameOfSupplier = (sid) => { if (!tplOf.has(sid)) { const t = guard(this, () => this.resolveTemplate(sid), null); tplOf.set(sid, t ? { id: t.id, name: t.name } : { id: 0, name: 'Без бланка' }); } return tplOf.get(sid); };
      const supOfClaim = new Map(this.db.prepare('SELECT cl.id, ct.supplier_id sid FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id').all().map((r) => [r.id, r.sid]));
      const g = new Map();
      for (const r of effRows) {
        const t = nameOfSupplier(supOfClaim.get(r.claim_id)); const x = g.get(t.name) || { template_id: t.id, name: t.name, claims: 0, evaluated: 0, paid: 0, partial: 0, none: 0, grew: 0, before: 0, recovered: 0 };
        x.claims++; if (r.outcome !== 'pending') { x.evaluated++; x.before += r.total_before; x.recovered += r.recovered; x[r.outcome] = (x[r.outcome] || 0) + 1; }
        g.set(t.name, x);
      }
      rows = [...g.values()].map((x) => ({ ...x, before: round2(x.before), recovered: round2(x.recovered), rate: x.before ? x.recovered / x.before : null, paidShare: x.evaluated ? x.paid / x.evaluated : null }));
      return { by, rows: rows.sort((a, b) => b.claims - a.claims), note: 'Эффект бланка — доля возвращённой суммы через 30 дней после отправки претензии (по снимкам выгрузок). Сравнивайте бланки только при достаточном числе оценённых претензий.' };
    } else {
      const keyFn = by === 'ao' ? (x) => x.ao || 'Без АО' : (x) => x.supplier;
      const sumList = eff ? (by === 'ao' ? eff.summary.byAo : eff.summary.bySupplier) : [];
      for (const [name, part] of group(keyFn)) {
        const e = sumList.find((s) => s.name === name);
        rows.push(mk(name, part, { id: by === 'supplier' ? part[0].supplier_id : null, share: grand ? sum(part, (x) => x.total) / grand : 0, claimsSent: e ? e.claims : 0, recoveryRate: e && e.rate !== null ? e.rate / 100 : null, recovered: e ? e.recovered : 0 }));
      }
    }
    return { by, rows: rows.sort((a, b) => b.total - a.total), note: 'Индекс риска 0–100: 35 % — доля долга старше года, 25 % — доля суммы без направленной претензии, 20 % — доля пеней, 20 % — рост долга с прошлой выгрузки. Это ориентир для приоритизации, а не оценка правомерности начислений.' };
  },

  // ---------- когорты претензий ----------
  insightsCohorts(f = {}) {
    const wins = [30, 60, 90];
    const per = wins.map((w) => ({ w, eff: this.analyticsEffect({ ao: f.ao, district: f.district, supplierId: f.supplierId, windowDays: w }) }));
    const months = new Map();
    for (const { w, eff } of per) {
      for (const r of eff.rows) {
        const m = String(r.sent_at).slice(0, 7);
        const x = months.get(m) || { month: m, claims: 0, sum: 0, byWin: {} };
        if (w === 30) { x.claims++; x.sum += r.total_before; }
        const b = x.byWin[w] || { evaluated: 0, before: 0, recovered: 0 };
        if (r.outcome !== 'pending') { b.evaluated++; b.before += r.total_before; b.recovered += r.recovered; }
        x.byWin[w] = b; months.set(m, x);
      }
    }
    const rows = [...months.values()].sort((a, b) => (a.month < b.month ? -1 : 1)).map((x) => ({
      month: x.month, claims: x.claims, sum: round2(x.sum),
      rates: wins.map((w) => { const b = x.byWin[w] || { evaluated: 0, before: 0, recovered: 0 }; return { w, evaluated: b.evaluated, rate: b.before ? b.recovered / b.before : null }; }),
    }));
    return { wins, rows };
  },

  // ---------- сквозные связи ----------
  /** Универсальный поиск для палитры Ctrl+K: потребители, поставщики, претензии. */
  globalSearch(q, limit = 8) {
    const t = lc(q).trim();
    if (t.length < 2) return { consumers: [], suppliers: [], claims: [] };
    const like = `%${t}%`;
    const consumers = this.db.prepare(`SELECT c.id, c.full_name name, c.email, c.inn, coalesce((SELECT sum(debt+penalty) FROM contracts WHERE consumer_id=c.id),0) total,
        (SELECT id FROM crm_cases WHERE consumer_id=c.id AND closed_at IS NULL) case_id
      FROM consumers c WHERE rulower(c.full_name) LIKE ? OR rulower(c.email) LIKE ? OR rulower(c.inn) LIKE ? OR rulower(c.phone) LIKE ?
        OR c.id IN (SELECT consumer_id FROM contracts WHERE rulower(contract_number) LIKE ? OR rulower(kp_number) LIKE ? OR rulower(premises_address) LIKE ?)
      ORDER BY total DESC LIMIT ?`).all(like, like, like, like, like, like, like, limit).map((r) => ({ ...r, total: round2(r.total) }));
    const suppliers = this.db.prepare(`SELECT s.id, s.name, s.inn, trim(coalesce(s.ao,'')) ao, (SELECT count(*) FROM contracts WHERE supplier_id=s.id) contracts
      FROM suppliers s WHERE rulower(s.name) LIKE ? OR rulower(s.inn) LIKE ? OR s.id IN (SELECT supplier_id FROM supplier_districts WHERE rulower(district) LIKE ?) ORDER BY s.name LIMIT ?`).all(like, like, like, limit);
    const claims = this.db.prepare(`SELECT cl.id, cl.claim_ref, cl.status, cl.total, c.full_name consumer, c.id consumer_id FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN consumers c ON c.id=ct.consumer_id
      WHERE rulower(cl.claim_ref) LIKE ? OR rulower(c.full_name) LIKE ? ORDER BY cl.id DESC LIMIT ?`).all(like, like, limit);
    return { consumers, suppliers, claims };
  },

  /** Карточка должника 360°: всё о потребителе из всех модулей + место в аналитике + единая хронология. */
  consumer360(id, now = new Date()) {
    const consumer = this.getConsumer(id);
    if (!consumer) throw new Error('Потребитель не найден');
    const contracts = this.db.prepare(`SELECT ct.id, ct.contract_number, ct.kp_number, ct.premises_address, ct.debt, ct.penalty, ct.supplier_id, s.name supplier, trim(coalesce(s.ao,'')) ao
      FROM contracts ct JOIN suppliers s ON s.id=ct.supplier_id WHERE ct.consumer_id=? ORDER BY ct.debt+ct.penalty DESC`).all(id)
      .map((c) => ({ ...c, total: round2(c.debt + c.penalty), lines: this.db.prepare('SELECT period, service_name, debt, penalty FROM debt_lines WHERE contract_id=? ORDER BY id').all(c.id) }));
    const series = this.db.prepare(`SELECT b.id batch_id, b.imported_at, b.file_name, sum(s.debt) debt, sum(s.penalty) penalty FROM contract_snapshots s JOIN import_batches b ON b.id=s.batch_id
      WHERE s.consumer_id=? AND coalesce(b.state,'')<>'rolled_back' GROUP BY b.id ORDER BY b.imported_at, b.id`).all(id).map((x) => ({ ...x, debt: round2(x.debt), penalty: round2(x.penalty), total: round2(x.debt + x.penalty) }));
    const claims = this.db.prepare(`SELECT cl.id, cl.claim_ref, cl.status, cl.total, cl.debt, cl.penalty, cl.created_at, ct.contract_number, ct.kp_number, s.name supplier, ct.supplier_id,
        (SELECT max(se.created_at) FROM sends se WHERE se.claim_id=cl.id AND se.status IN ('sent','queued','delivered')) sent_at,
        (SELECT se.status FROM sends se WHERE se.claim_id=cl.id ORDER BY se.id DESC LIMIT 1) send_status
      FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN suppliers s ON s.id=ct.supplier_id WHERE ct.consumer_id=? ORDER BY cl.id DESC`).all(id);
    const hist = this.consumerHistory(id);
    const caseRow = this.db.prepare('SELECT id, stage, closed_at FROM crm_cases WHERE consumer_id=? ORDER BY closed_at IS NULL DESC, id DESC LIMIT 1').get(id);
    let crm = null;
    if (caseRow) { const full = guard(this, () => this.crmGetCase(caseRow.id, now), null); if (full) crm = { id: full.id, stage: full.stage, stage_title: C.STAGE_TITLE[full.stage] || full.stage, closed: !!full.closed_at, close_reason: full.close_reason, assignee: full.assignee, score: full.score, level: full.level, factors: full.factors, age_days: full.age_days, limitation: full.limitation, next_action: full.next_action, open_tasks: full.tasks.filter((t) => t.status === 'open').slice(0, 5), promises: full.promises.slice(0, 3), plan: (full.plans || []).find((p) => p.status === 'active') || null, readiness: full.readiness }; }
    // положение в аналитике
    const facts = this.insFacts({}, now), debtors = I.groupByConsumer(facts);
    const par = I.pareto(debtors.map((d) => ({ consumer_id: d.consumer_id, total: d.total })));
    const me = par.rows.find((r) => r.consumer_id === id);
    const mine = facts.filter((x) => x.consumer_id === id);
    const total = round2(sum(contracts, (c) => c.total));
    const analytics = {
      total, rank: me ? me.rank : null, of: par.count, cls: me ? me.cls : null, share: me ? me.share : 0,
      ageDays: mine.length ? Math.max(...mine.map((x) => x.age_days)) : 0, limitation: mine.reduce((w, x) => (['expired', 'warn', 'ok', 'unknown'].indexOf(x.limitation) < ['expired', 'warn', 'ok', 'unknown'].indexOf(w) ? x.limitation : w), 'unknown'),
      trend: mine.length ? (mine.every((x) => x.trend === 'na') ? 'na' : sum(mine, (x) => x.delta || 0) > EPS ? 'grew' : sum(mine, (x) => x.delta || 0) < -EPS ? 'fell' : mine.some((x) => x.trend === 'new') ? 'new' : 'same') : 'na',
      delta: mine.length && mine.some((x) => x.delta !== null) ? round2(sum(mine, (x) => x.delta || 0)) : null, claimState: mine.length ? mine.reduce((w, x) => ((({ delivered: 5, sent: 4, bounced: 3, ready: 2, draft: 1, none: 0 })[x.claim_state] > ({ delivered: 5, sent: 4, bounced: 3, ready: 2, draft: 1, none: 0 })[w]) ? x.claim_state : w), 'none') : 'none',
    };
    // единая хронология всех модулей
    const tl = [];
    for (const c of claims) tl.push({ at: c.created_at, module: 'claims', icon: '▧', title: `Создана претензия № ${c.claim_ref || c.id}`, detail: `${c.supplier} · ${C.fmtRub(c.total)} ₽`, ref: { type: 'claim', id: c.id } });
    for (const s of hist.sends) tl.push({ at: s.sent_at, module: 'mail', icon: '✉', title: ({ sent: 'Письмо отправлено', queued: 'Письмо в «Исходящих»', delivered: 'Письмо доставлено', failed: 'Письмо не доставлено' })[s.send_status] || 'Письмо', detail: `${s.recipient} · № ${s.claim_ref || s.claim_id}${s.error ? ' · ' + s.error : ''}`, ref: { type: 'claim', id: s.claim_id } });
    for (const a of this.db.prepare('SELECT a.id, a.kind, a.outcome, a.text, a.amount, a.author, a.created_at, a.case_id FROM crm_activities a JOIN crm_cases cs ON cs.id=a.case_id WHERE cs.consumer_id=?').all(id)) tl.push({ at: a.created_at, module: 'crm', icon: '◎', title: a.kind === 'payment' ? 'Оплата' : (C.ACTIVITY_KINDS[a.kind] || a.kind), detail: [a.outcome && (C.CALL_OUTCOMES[a.outcome] || a.outcome), a.text].filter(Boolean).join(' · '), amount: a.amount || 0, ref: { type: 'case', id: a.case_id } });
    for (const m of hist.comments) tl.push({ at: m.created_at, module: 'consumers', icon: '♙', title: 'Комментарий', detail: m.text, ref: null });
    series.forEach((p, i) => { const prev = series[i - 1]; tl.push({ at: p.imported_at, module: 'import', icon: '⇧', title: `Выгрузка «${p.file_name}»`, detail: prev ? `Долг ${C.fmtRub(prev.total)} → ${C.fmtRub(p.total)} ₽` : `Долг ${C.fmtRub(p.total)} ₽`, ref: { type: 'batch', id: p.batch_id } }); });
    tl.sort((a, b) => (String(a.at) < String(b.at) ? 1 : -1));
    const actions = buildPersonalActions(consumer, mine, crm, analytics);
    return { consumer, emails: String(consumer.email || '').split(/[;,\s]+/).filter(Boolean), contracts, series, claims, sends: hist.sends, crm, analytics, timeline: tl.slice(0, 250), actions, total };
  },

  /** Карточка поставщика 360°. */
  supplier360(id, now = new Date()) {
    const sup = this.getSupplier(id);
    if (!sup) throw new Error('Поставщик не найден');
    const facts = this.insFacts({ supplierId: id }, now), debtors = I.groupByConsumer(facts);
    const total = round2(sum(facts, (x) => x.total));
    const claimed = sum(facts.filter((x) => x.claim_state === 'sent' || x.claim_state === 'delivered'), (x) => x.total);
    const claimsByStatus = this.db.prepare('SELECT cl.status, count(*) n FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id WHERE ct.supplier_id=? GROUP BY cl.status').all(id);
    const stages = {};
    for (const d of debtors) { const k = d.stage_title || 'Нет дела'; stages[k] = (stages[k] || 0) + 1; }
    const tpl = this.resolveTemplate(id);
    const trend = this.analyticsTrend({ supplierId: id });
    const eff = guard(this, () => this.analyticsEffect({ supplierId: id, windowDays: 30 }), null);
    return {
      supplier: { id: sup.id, name: sup.name, inn: sup.inn, kpp: sup.kpp, ao: sup.ao, email: sup.email, phone: sup.phone, outlook_account: sup.outlook_account, districts: sup.districts },
      template: tpl ? { id: tpl.id, name: tpl.name, own: !!(sup.template_id) } : null,
      kpi: { total, debt: round2(sum(facts, (x) => x.debt)), penalty: round2(sum(facts, (x) => x.penalty)), debtors: debtors.length, contracts: facts.length, coverage: total ? claimed / total : 0, avgAge: total ? Math.round(sum(facts, (x) => x.age_days * x.total) / total) : 0, recoveryRate: eff && eff.summary.rate !== null ? eff.summary.rate / 100 : null, claimsSent: eff ? eff.summary.claims : 0 },
      claimsByStatus, stages: Object.entries(stages).map(([title, count]) => ({ title, count })),
      top: debtors.sort((a, b) => b.total - a.total).slice(0, 10).map((d) => ({ consumer_id: d.consumer_id, consumer: d.consumer, total: round2(d.total), claim_state: d.claim_state, stage_title: d.stage_title })),
      series: trend.points.map((p) => ({ at: p.imported_at, total: p.total, debtors: p.debtors })),
    };
  },
};

/** Персональные рекомендации по одному должнику (на основании тех же правил, что и в «Аналитическом центре»). */
function buildPersonalActions(consumer, facts, crm, an) {
  const out = [];
  const email = !!String(consumer.email || '').trim();
  if (!facts.length) return [{ severity: 'low', text: 'Долга нет — действий не требуется', go: null }];
  if (!email) out.push({ severity: 'med', text: 'Заполните Email — без него претензию не отправить', go: { view: 'consumers', type: 'consumer-edit' } });
  if (an.claimState === 'none' || an.claimState === 'draft') out.push({ severity: email ? 'high' : 'med', text: 'Подготовить и направить претензию', go: { view: 'claims', ctx: { search: consumer.full_name } } });
  if (an.claimState === 'ready') out.push({ severity: 'med', text: 'Претензия подтверждена — отправьте письмо', go: { view: 'claims', ctx: { search: consumer.full_name, status: 'approved' } } });
  if (an.claimState === 'bounced') out.push({ severity: 'high', text: 'Письмо не доставлено — уточните адрес и отправьте снова', go: { view: 'mail', ctx: { search: consumer.full_name } } });
  if (!crm) out.push({ severity: 'low', text: 'Открыть дело в CRM: ответственный, задачи, контроль сроков', go: { type: 'case-open' } });
  else if (!crm.closed && crm.next_action) out.push({ severity: 'med', text: crm.next_action.title, go: { type: 'case' } });
  if (an.limitation === 'warn' || an.limitation === 'expired') out.push({ severity: 'high', text: an.limitation === 'expired' ? 'Исковая давность по раннему периоду, вероятно, истекла — проверьте с юристом' : 'Приближается граница исковой давности', go: { type: 'case' } });
  if (an.trend === 'grew' && (an.claimState === 'sent' || an.claimState === 'delivered')) out.push({ severity: 'high', text: 'Долг растёт после претензии — рассмотрите рассрочку или передачу юристам', go: { type: 'case' } });
  const rank = { high: 0, med: 1, low: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
