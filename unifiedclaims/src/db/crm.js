'use strict';
// CRM досудебной работы с должниками. Миксин для AppDatabase (по образцу analytics.js).
// Дело (crm_cases) — одно открытое на потребителя; долг считается «вживую» по договорам, в деле хранится только история работы.

const C = require('../core/crm');

const { EPS, round2 } = C;
const CRM_SCHEMA = `
CREATE TABLE IF NOT EXISTS crm_cases(
 id INTEGER PRIMARY KEY, consumer_id INTEGER NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
 stage TEXT NOT NULL DEFAULT 'identified', assignee TEXT NOT NULL DEFAULT '',
 opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, stage_changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 closed_at TEXT, close_reason TEXT NOT NULL DEFAULT '', close_note TEXT NOT NULL DEFAULT '',
 debt_at_open REAL NOT NULL DEFAULT 0, penalty_at_open REAL NOT NULL DEFAULT 0, last_total REAL NOT NULL DEFAULT 0,
 claims_from TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_open ON crm_cases(consumer_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS ix_crm_cases_consumer ON crm_cases(consumer_id);
CREATE TABLE IF NOT EXISTS crm_activities(
 id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES crm_cases(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', amount REAL NOT NULL DEFAULT 0,
 author TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_crm_act_case ON crm_activities(case_id, id);
CREATE TABLE IF NOT EXISTS crm_tasks(
 id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES crm_cases(id) ON DELETE CASCADE,
 kind TEXT NOT NULL DEFAULT 'other', title TEXT NOT NULL, due_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
 assignee TEXT NOT NULL DEFAULT '', auto_key TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, done_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_crm_task_case ON crm_tasks(case_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_crm_task_auto ON crm_tasks(case_id, auto_key) WHERE auto_key<>'';
CREATE TABLE IF NOT EXISTS crm_promises(
 id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES crm_cases(id) ON DELETE CASCADE,
 promised_date TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', note TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_crm_prom_case ON crm_promises(case_id, status);
CREATE TABLE IF NOT EXISTS crm_plans(
 id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES crm_cases(id) ON DELETE CASCADE,
 status TEXT NOT NULL DEFAULT 'active', total REAL NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_crm_plan_case ON crm_plans(case_id, status);
CREATE TABLE IF NOT EXISTS crm_plan_items(
 id INTEGER PRIMARY KEY, plan_id INTEGER NOT NULL REFERENCES crm_plans(id) ON DELETE CASCADE,
 due_date TEXT NOT NULL, amount REAL NOT NULL, paid_amount REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', paid_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_crm_item_plan ON crm_plan_items(plan_id);
`;

const SENT_STATUSES = "('sent','queued','delivered')";
const ACTIVE_KINDS = ['call', 'sms', 'email', 'visit', 'letter', 'note', 'promise', 'plan', 'payment', 'claim'];
const inList = (ids) => ids.map(Number).filter(Number.isFinite).join(',') || '0';
const lc = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');

function guard(db, fn) { try { return fn(); } catch (e) { try { db.audit('crm', 0, 'error', String(e.message).slice(0, 300)); } catch { /* журнал не критичен */ } return null; } }

module.exports = {
  CRM_SCHEMA,

  initCrm() {
    this.db.exec(CRM_SCHEMA);
    this.crmUser = this.crmUser || '';
    this._crmTickAt = 0;
  },

  // ---------- настройки ----------
  crmCfg() {
    const cfg = { ...C.DEFAULT_CFG };
    for (const r of this.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'crm.%'").all()) {
      const k = r.key.slice(4);
      if (!(k in cfg)) continue;
      cfg[k] = typeof C.DEFAULT_CFG[k] === 'boolean' ? r.value === '1' : Number(r.value);
    }
    return cfg;
  },
  crmSetCfg(values = {}) {
    const def = C.DEFAULT_CFG;
    this.tx(() => {
      for (const [k, v] of Object.entries(values)) {
        if (!(k in def)) continue;
        let val;
        if (typeof def[k] === 'boolean') val = v ? '1' : '0';
        else { val = Number(v); if (!Number.isFinite(val) || val < 0 || val > 3650) throw new Error(`Параметр «${k}»: введите число от 0 до 3650`); val = String(Math.round(val)); }
        this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('crm.' + k, val);
      }
      this.audit('crm', 0, 'settings', JSON.stringify(values));
    });
    return this.crmCfg();
  },

  // ---------- загрузка дел с расчётными полями ----------
  /** Открытые дела (или дела по списку id) с долгом, претензиями, задачами, обещаниями, рассрочкой и приоритетом. */
  _crmLoad({ ids = null, closed = false, now = new Date() } = {}) {
    const cfg = this.crmCfg();
    const sel = ids ? `cs.id IN (${inList(ids)})` : (closed ? 'cs.closed_at IS NOT NULL' : 'cs.closed_at IS NULL');
    const cases = this.db.prepare(`SELECT cs.*, c.full_name, c.email, c.phone, c.inn FROM crm_cases cs JOIN consumers c ON c.id=cs.consumer_id WHERE ${sel} ORDER BY cs.id`).all();
    if (!cases.length) return [];
    const scope = ids && ids.length <= 200;
    const caseIn = scope ? ` AND case_id IN (${inList(ids)})` : '';
    const consIn = scope ? ` AND k.consumer_id IN (${cases.map((x) => x.consumer_id).join(',')})` : '';
    const map = (rows, key = 'case_id') => new Map(rows.map((r) => [r[key], r]));

    const money = map(this.db.prepare(`SELECT k.consumer_id, sum(k.debt) debt, sum(k.penalty) penalty,
        sum(CASE WHEN trim(coalesce(k.premises_address,''))<>'' THEN 1 ELSE 0 END) addr, count(*) contracts,
        group_concat(DISTINCT CASE WHEN k.debt+k.penalty>0 THEN s.name END) suppliers,
        group_concat(DISTINCT trim(coalesce(s.ao,''))) aos, min(k.contract_number) contract
      FROM contracts k JOIN suppliers s ON s.id=k.supplier_id WHERE 1=1${consIn} GROUP BY k.consumer_id`).all(), 'consumer_id');
    const supSet = new Map();
    for (const r of this.db.prepare(`SELECT DISTINCT k.consumer_id, k.supplier_id FROM contracts k WHERE k.debt+k.penalty>0${consIn}`).all()) {
      if (!supSet.has(r.consumer_id)) supSet.set(r.consumer_id, new Set());
      supSet.get(r.consumer_id).add(r.supplier_id);
    }
    const periods = new Map();
    for (const r of this.db.prepare(`SELECT k.consumer_id, dl.period FROM debt_lines dl JOIN contracts k ON k.id=dl.contract_id WHERE dl.debt+dl.penalty>0${consIn}`).all()) {
      if (!periods.has(r.consumer_id)) periods.set(r.consumer_id, []);
      periods.get(r.consumer_id).push(r.period);
    }
    const sends = new Map();
    for (const r of this.db.prepare(`SELECT k.consumer_id, se.created_at sent_at, se.status, cl.id claim_id, cl.claim_ref
        FROM sends se JOIN claims cl ON cl.id=se.claim_id JOIN contracts k ON k.id=cl.contract_id
        WHERE se.status IN ${SENT_STATUSES}${consIn} ORDER BY se.id`).all()) {
      if (!sends.has(r.consumer_id)) sends.set(r.consumer_id, []);
      sends.get(r.consumer_id).push(r);
    }
    const lastAct = map(this.db.prepare(`SELECT case_id, max(created_at) at FROM crm_activities WHERE kind IN (${ACTIVE_KINDS.map((k) => `'${k}'`).join(',')})${caseIn} GROUP BY case_id`).all());
    const tasks = map(this.db.prepare(`SELECT case_id, count(*) n, min(due_date) next_due, sum(CASE WHEN due_date < ? THEN 1 ELSE 0 END) overdue FROM crm_tasks WHERE status='open'${caseIn} GROUP BY case_id`).all(C.isoDay(now)));
    const prom = map(this.db.prepare(`SELECT case_id, sum(CASE WHEN status='broken' THEN 1 ELSE 0 END) broken, min(CASE WHEN status='pending' THEN promised_date END) pending_date FROM crm_promises WHERE 1=1${caseIn} GROUP BY case_id`).all());
    const plans = map(this.db.prepare(`SELECT p.case_id, p.id plan_id, p.status, p.total, sum(CASE WHEN i.status='overdue' THEN 1 ELSE 0 END) overdue
        FROM crm_plans p LEFT JOIN crm_plan_items i ON i.plan_id=p.id WHERE p.status='active'${caseIn.replace('case_id', 'p.case_id')} GROUP BY p.id`).all());

    return cases.map((cs) => {
      const m = money.get(cs.consumer_id) || { debt: 0, penalty: 0, addr: 0, contracts: 0, suppliers: '', aos: '', contract: '' };
      const own = (sends.get(cs.consumer_id) || []).filter((s) => !cs.claims_from || s.sent_at > cs.claims_from);
      const last = own[own.length - 1];
      const pr = prom.get(cs.id) || {}, pl = plans.get(cs.id), tk = tasks.get(cs.id) || {};
      const total = round2((m.debt || 0) + (m.penalty || 0));
      const oldest = C.oldestPeriod(periods.get(cs.consumer_id));
      const claimAge = last ? C.daysBetween(C.isoDay(C.parseDate(last.sent_at)), C.isoDay(now)) : null;
      const claimExpiresOn = last ? C.addDays(C.isoDay(C.parseDate(last.sent_at)), cfg.claim_days) : '';
      const ctx = {
        total, oldestPeriod: oldest, stage: cs.stage, claimSentAt: last ? last.sent_at : '', claimDelivered: own.some((s) => s.status === 'delivered'),
        brokenPromises: pr.broken || 0, pendingPromise: !!pr.pending_date, pendingPromiseDate: pr.pending_date || '', planStatus: pl ? pl.status : '',
        planOverdue: pl ? (pl.overdue || 0) > 0 : false, lastActivityAt: (lastAct.get(cs.id) || {}).at || cs.opened_at,
        hasEmail: !!String(cs.email || '').trim(), hasPhone: !!String(cs.phone || '').trim(), hasInn: !!String(cs.inn || '').trim(), hasAddress: (m.addr || 0) > 0,
        claimExpired: claimAge !== null && claimAge >= cfg.claim_days, claimExpiresOn,
      };
      const sc = C.scoreCase(ctx, now, cfg);
      return {
        ...cs, consumer_name: cs.full_name, debt: round2(m.debt || 0), penalty: round2(m.penalty || 0), total, suppliers: m.suppliers || '', ao: (m.aos || '').split(',').map((x) => x.trim()).filter(Boolean).join(', '),
        supplier_ids: [...(supSet.get(cs.consumer_id) || [])], contract: m.contract || '', oldest_period: oldest, age_days: sc.ageDays, limitation: sc.limitation,
        claim_sent_at: ctx.claimSentAt, claim_ref: last ? last.claim_ref : '', claim_expires_on: claimExpiresOn, claim_expired: ctx.claimExpired, claim_delivered: ctx.claimDelivered,
        broken_promises: ctx.brokenPromises, pending_promise_date: ctx.pendingPromiseDate, plan_status: ctx.planStatus, plan_overdue: ctx.planOverdue,
        last_activity_at: ctx.lastActivityAt, open_tasks: tk.n || 0, overdue_tasks: tk.overdue || 0, next_task_date: tk.next_due || '',
        score: sc.score, level: sc.level, factors: sc.factors, _ctx: ctx,
      };
    });
  },

  // ---------- внутренние операции ----------
  _crmLog(caseId, kind, text, extra = {}) {
    this.db.prepare('INSERT INTO crm_activities(case_id,kind,outcome,text,amount,author) VALUES(?,?,?,?,?,?)')
      .run(caseId, kind, extra.outcome || '', String(text || ''), Number(extra.amount) || 0, extra.author === undefined ? (this.crmUser || '') : extra.author);
  },
  _crmTotal(consumerId) {
    const r = this.db.prepare('SELECT coalesce(sum(debt),0) d, coalesce(sum(penalty),0) p FROM contracts WHERE consumer_id=?').get(consumerId);
    return { debt: round2(r.d), penalty: round2(r.p), total: round2(r.d + r.p) };
  },
  _crmOpenCase(consumerId) { return this.db.prepare('SELECT * FROM crm_cases WHERE consumer_id=? AND closed_at IS NULL').get(consumerId) || null; },
  _crmCreate(consumerId, { assignee = '', stage, note = '' } = {}) {
    const t = this._crmTotal(consumerId);
    const prev = this.db.prepare('SELECT max(closed_at) c FROM crm_cases WHERE consumer_id=? AND closed_at IS NOT NULL').get(consumerId);
    const since = prev && prev.c ? prev.c : '';
    // уже направленные (после предыдущего закрытого дела) претензии определяют начальную стадию
    const sent = this.db.prepare(`SELECT cl.claim_ref, se.created_at FROM sends se JOIN claims cl ON cl.id=se.claim_id JOIN contracts k ON k.id=cl.contract_id
      WHERE k.consumer_id=? AND se.status IN ${SENT_STATUSES} AND se.created_at > ? ORDER BY se.id DESC LIMIT 1`).get(consumerId, since);
    const st = stage || (sent ? 'claim_sent' : 'identified');
    const id = Number(this.db.prepare('INSERT INTO crm_cases(consumer_id,stage,assignee,debt_at_open,penalty_at_open,last_total,claims_from) VALUES(?,?,?,?,?,?,?)')
      .run(consumerId, st, assignee, t.debt, t.penalty, t.total, since).lastInsertRowid);
    this._crmLog(id, 'system', `Дело открыто. Долг ${C.fmtRub(t.total)} ₽ (основной ${C.fmtRub(t.debt)}, пени ${C.fmtRub(t.penalty)})${note ? '. ' + note : ''}`, { author: '' });
    if (sent) this._crmLog(id, 'claim', `Ранее направлена претензия${sent.claim_ref ? ' №' + sent.claim_ref : ''} (${C.fmtRu(C.isoDay(C.parseDate(sent.created_at)))})`, { author: '' });
    return id;
  },
  _crmMove(cs, stage, note = '') {
    if (cs.stage === stage) return;
    this.db.prepare('UPDATE crm_cases SET stage=?,stage_changed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(stage, cs.id);
    this._crmLog(cs.id, 'stage', `${C.STAGE_TITLE[cs.stage] || cs.stage} → ${C.STAGE_TITLE[stage]}${note ? '. ' + note : ''}`);
    cs.stage = stage;
  },
  _crmClose(cs, reason, note = '', totals = null) {
    const t = totals || this._crmTotal(cs.consumer_id);
    this.db.prepare('UPDATE crm_cases SET closed_at=CURRENT_TIMESTAMP,close_reason=?,close_note=?,last_total=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(reason, note, t.total, cs.id);
    this.db.prepare("UPDATE crm_tasks SET status='cancelled',done_at=CURRENT_TIMESTAMP WHERE case_id=? AND status='open'").run(cs.id);
    const kept = reason === 'paid' || reason === 'plan_done';
    this.db.prepare(`UPDATE crm_promises SET status=?,resolved_at=CURRENT_TIMESTAMP WHERE case_id=? AND status='pending'`).run(kept ? 'kept' : 'cancelled', cs.id);
    this.db.prepare("UPDATE crm_plans SET status=?,closed_at=CURRENT_TIMESTAMP WHERE case_id=? AND status='active'").run(kept ? 'completed' : 'cancelled', cs.id);
    this._crmLog(cs.id, 'system', `Дело закрыто: ${C.CLOSE_REASONS[reason]}${note ? '. ' + note : ''}`);
  },
  /** Платёж: гасит ближайшие пункты рассрочки, закрывает обещания (в т. ч. нарушенные не более 14 дн. назад). */
  _crmApplyPayment(cs, amount, now = new Date()) {
    let left = round2(amount);
    const plan = this.db.prepare("SELECT id FROM crm_plans WHERE case_id=? AND status='active'").get(cs.id);
    if (plan) {
      for (const it of this.db.prepare("SELECT * FROM crm_plan_items WHERE plan_id=? AND status<>'paid' ORDER BY due_date,id").all(plan.id)) {
        if (left <= EPS) break;
        const need = round2(it.amount - it.paid_amount), put = Math.min(need, left);
        const paid = round2(it.paid_amount + put);
        this.db.prepare("UPDATE crm_plan_items SET paid_amount=?,status=?,paid_at=CASE WHEN ?>=amount-0.005 THEN CURRENT_TIMESTAMP ELSE paid_at END WHERE id=?").run(paid, paid >= it.amount - EPS ? 'paid' : it.status, paid, it.id);
        left = round2(left - put);
      }
      if (!this.db.prepare("SELECT 1 FROM crm_plan_items WHERE plan_id=? AND status<>'paid'").get(plan.id)) {
        this.db.prepare("UPDATE crm_plans SET status='completed',closed_at=CURRENT_TIMESTAMP WHERE id=?").run(plan.id);
        this._crmLog(cs.id, 'plan', 'График рассрочки выполнен полностью', { author: '' });
      }
    }
    // обещание закрывается платежом не меньше обещанной суммы (или любым, если сумма не указана); нарушенное недавно — засчитывается с опозданием
    const row = this.db.prepare("SELECT * FROM crm_promises WHERE case_id=? AND (status='pending' OR (status='broken' AND resolved_at >= datetime('now','-14 days'))) AND amount<=? + 0.005 ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, promised_date LIMIT 1").get(cs.id, amount);
    if (row) {
      this.db.prepare("UPDATE crm_promises SET status='kept',resolved_at=CURRENT_TIMESTAMP WHERE id=?").run(row.id);
      this._crmLog(cs.id, 'promise', `Обещание на ${C.fmtRu(row.promised_date)} выполнено${row.status === 'broken' ? ' (с опозданием)' : ''}`, { author: '' });
    }
    return true;
  },

  // ---------- автоматизация ----------
  /**
   * Синхронизация с реестром: открывает дела по новым должникам, фиксирует оплаты (снижение долга), закрывает погашенные дела.
   * Вызывается после каждой загрузки реестра; идемпотентна.
   */
  crmSync({ now = new Date(), openNew = null } = {}) {
    const cfg = this.crmCfg();
    const out = { opened: 0, closed: 0, payments: 0, collected: 0 };
    this.tx(() => {
      for (const cs of this.db.prepare('SELECT * FROM crm_cases WHERE closed_at IS NULL').all()) {
        const t = this._crmTotal(cs.consumer_id);
        if (t.total <= EPS) {
          const paidAmount = round2(cs.last_total);
          if (paidAmount > EPS) { this._crmLog(cs.id, 'payment', `Задолженность погашена полностью (поступление ${C.fmtRub(paidAmount)} ₽)`, { amount: paidAmount, author: '' }); this._crmApplyPayment(cs, paidAmount, now); out.payments++; out.collected = round2(out.collected + paidAmount); }
          const hadPlan = this.db.prepare('SELECT 1 FROM crm_plans WHERE case_id=?').get(cs.id);
          this._crmClose(cs, hadPlan ? 'plan_done' : 'paid', 'Закрыто автоматически: долга нет в реестре', t);
          out.closed++;
        } else if (t.total < cs.last_total - EPS) {
          const paidAmount = round2(cs.last_total - t.total);
          this._crmLog(cs.id, 'payment', `Долг снизился на ${C.fmtRub(paidAmount)} ₽ (было ${C.fmtRub(cs.last_total)}, стало ${C.fmtRub(t.total)})`, { amount: paidAmount, author: '' });
          this._crmApplyPayment(cs, paidAmount, now);
          this.db.prepare('UPDATE crm_cases SET last_total=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(t.total, cs.id);
          out.payments++; out.collected = round2(out.collected + paidAmount);
        } else if (t.total > cs.last_total + EPS) {
          this._crmLog(cs.id, 'system', `Долг вырос на ${C.fmtRub(t.total - cs.last_total)} ₽ (новые начисления): ${C.fmtRub(t.total)} ₽`, { author: '' });
          this.db.prepare('UPDATE crm_cases SET last_total=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(t.total, cs.id);
        }
      }
      if (openNew === null ? cfg.auto_open : openNew) {
        const rows = this.db.prepare(`SELECT c.id FROM consumers c WHERE (SELECT coalesce(sum(debt+penalty),0) FROM contracts WHERE consumer_id=c.id) > 0.005
          AND NOT EXISTS (SELECT 1 FROM crm_cases WHERE consumer_id=c.id AND closed_at IS NULL)`).all();
        for (const r of rows) { this._crmCreate(r.id); out.opened++; }
      }
      if (out.opened || out.closed || out.payments) this.audit('crm', 0, 'sync', `открыто ${out.opened}, закрыто ${out.closed}, оплат ${out.payments}, собрано ${C.fmtRub(out.collected)}`);
    });
    return out;
  },

  /** Синхронизация, не прерывающая вызывающий процесс (импорт реестра не должен падать из-за CRM). */
  crmSyncSafe(opts) { return guard(this, () => this.crmSync(opts)); },

  /** Просрочки по календарю: нарушенные обещания и платежи рассрочки, истёкший срок претензии → задачи. Идемпотентно. */
  crmTick({ now = new Date(), force = false } = {}) {
    if (!force && Date.now() - this._crmTickAt < 30000) return null;
    this._crmTickAt = Date.now();
    const cfg = this.crmCfg(), today = C.isoDay(now);
    const out = { brokenPromises: 0, overduePayments: 0, tasks: 0 };
    const addTask = (caseId, kind, title, due, key) => {
      const r = this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,(SELECT assignee FROM crm_cases WHERE id=?))').run(caseId, kind, title, due, key, caseId);
      if (r.changes) out.tasks++;
    };
    this.tx(() => {
      for (const p of this.db.prepare(`SELECT p.*, cs.id cid FROM crm_promises p JOIN crm_cases cs ON cs.id=p.case_id WHERE p.status='pending' AND p.promised_date < ? AND cs.closed_at IS NULL`).all(today)) {
        this.db.prepare("UPDATE crm_promises SET status='broken',resolved_at=CURRENT_TIMESTAMP WHERE id=?").run(p.id);
        this._crmLog(p.cid, 'promise', `Обещание оплатить до ${C.fmtRu(p.promised_date)}${p.amount > 0 ? ' (' + C.fmtRub(p.amount) + ' ₽)' : ''} не выполнено`, { author: '' });
        addTask(p.cid, 'call', 'Связаться: обещание не выполнено', today, `promise:${p.id}`);
        out.brokenPromises++;
      }
      for (const it of this.db.prepare(`SELECT i.*, p.case_id cid, p.id pid FROM crm_plan_items i JOIN crm_plans p ON p.id=i.plan_id JOIN crm_cases cs ON cs.id=p.case_id
          WHERE p.status='active' AND i.status IN ('pending','overdue') AND i.due_date < ? AND cs.closed_at IS NULL`).all(today)) {
        if (it.status === 'pending') {
          this.db.prepare("UPDATE crm_plan_items SET status='overdue' WHERE id=?").run(it.id);
          this._crmLog(it.cid, 'plan', `Просрочен платёж по рассрочке от ${C.fmtRu(it.due_date)} (${C.fmtRub(it.amount - it.paid_amount)} ₽)`, { author: '' });
          addTask(it.cid, 'call', 'Связаться: просрочен платёж по рассрочке', today, `plan-item:${it.id}`);
          out.overduePayments++;
        }
        if (C.daysBetween(it.due_date, today) > cfg.plan_grace_days) {
          this.db.prepare("UPDATE crm_plans SET status='broken',closed_at=CURRENT_TIMESTAMP WHERE id=? AND status='active'").run(it.pid);
          this._crmLog(it.cid, 'plan', 'Рассрочка нарушена: просрочка превысила допустимую', { author: '' });
        }
      }
      for (const cs of this._crmLoad({ now })) {
        if (cs.stage === 'claim_sent' && cs.claim_expired && cs.total > EPS) {
          const key = `claim-expired:${cs.claim_ref || cs.claim_sent_at}`;
          addTask(cs.id, 'decision', 'Срок по претензии истёк: рассрочка или передача юристам', today, key);
        }
      }
    });
    return out;
  },

  /** Хук: претензия отправлена — дело двигается в «Претензия направлена», создаётся задача проверить оплату. */
  crmOnClaimSent(claimId, now = new Date()) {
    return guard(this, () => this.tx(() => {
      const cl = this.db.prepare('SELECT cl.id, cl.claim_ref, cl.total, k.consumer_id FROM claims cl JOIN contracts k ON k.id=cl.contract_id WHERE cl.id=?').get(claimId);
      if (!cl) return null;
      let cs = this._crmOpenCase(cl.consumer_id);
      if (!cs) {
        if (this._crmTotal(cl.consumer_id).total <= EPS) return null;
        cs = this._crmCreate(cl.consumer_id, { stage: 'identified' }); cs = this.db.prepare('SELECT * FROM crm_cases WHERE id=?').get(cs);
      }
      if (['identified', 'reminder'].includes(cs.stage)) this._crmMove(cs, 'claim_sent', 'претензия направлена');
      const ref = cl.claim_ref ? '№' + cl.claim_ref : '#' + cl.id;
      this._crmLog(cs.id, 'claim', `Претензия ${ref} на ${C.fmtRub(cl.total)} ₽ направлена`);
      this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,?)')
        .run(cs.id, 'check_payment', `Проверить оплату по претензии ${ref}`, C.addDays(C.isoDay(now), this.crmCfg().claim_days), `claim:${cl.id}`, cs.assignee);
      return cs.id;
    }));
  },
  /** Хук: письмо с претензией не доставлено — претензия фактически не вручена, срок ожидания не идёт. */
  crmOnBounce(claimId, reason = '', now = new Date()) {
    return guard(this, () => this.tx(() => {
      const cl = this.db.prepare('SELECT cl.claim_ref, k.consumer_id FROM claims cl JOIN contracts k ON k.id=cl.contract_id WHERE cl.id=?').get(claimId);
      const cs = cl && this._crmOpenCase(cl.consumer_id);
      if (!cs) return null;
      const ref = cl.claim_ref ? '№' + cl.claim_ref : '#' + claimId;
      this._crmLog(cs.id, 'claim', `Претензия ${ref} не доставлена${reason ? ': ' + String(reason).slice(0, 200) : ''}`, { author: '' });
      this.db.prepare("UPDATE crm_tasks SET status='cancelled',done_at=CURRENT_TIMESTAMP WHERE case_id=? AND status='open' AND auto_key=?").run(cs.id, `claim:${claimId}`);
      this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,?)')
        .run(cs.id, 'contacts', `Уточнить адрес: претензия ${ref} не доставлена`, C.isoDay(now), `bounce:${claimId}`, cs.assignee);
      const alive = this.db.prepare(`SELECT 1 FROM sends se JOIN claims c2 ON c2.id=se.claim_id JOIN contracts k ON k.id=c2.contract_id
        WHERE k.consumer_id=? AND se.status IN ${SENT_STATUSES} AND se.created_at > ?`).get(cs.consumer_id, cs.claims_from);
      if (!alive && cs.stage === 'claim_sent') this._crmMove(cs, 'reminder', 'претензия не доставлена, срок ожидания не идёт');
      return cs.id;
    }));
  },
  crmOnDelivered(claimId) {
    return guard(this, () => {
      const cl = this.db.prepare('SELECT cl.claim_ref, k.consumer_id FROM claims cl JOIN contracts k ON k.id=cl.contract_id WHERE cl.id=?').get(claimId);
      const cs = cl && this._crmOpenCase(cl.consumer_id);
      if (cs) this._crmLog(cs.id, 'claim', `Доставка претензии ${cl.claim_ref ? '№' + cl.claim_ref : '#' + claimId} подтверждена`, { author: '' });
    });
  },
  /** Хук слияния потребителей: дела dropId переходят к keepId (если у обоих есть открытые — объединяются). */
  crmOnMerge(keepId, dropId) {
    const drop = this._crmOpenCase(dropId), keep = this._crmOpenCase(keepId);
    if (drop && keep) {
      for (const t of ['crm_activities', 'crm_tasks', 'crm_promises', 'crm_plans']) {
        if (t === 'crm_tasks') this.db.prepare("UPDATE OR IGNORE crm_tasks SET case_id=? WHERE case_id=?").run(keep.id, drop.id);
        else this.db.prepare(`UPDATE ${t} SET case_id=? WHERE case_id=?`).run(keep.id, drop.id);
      }
      this._crmLog(keep.id, 'system', `Объединено с делом потребителя #${dropId}`, { author: '' });
      this.db.prepare('DELETE FROM crm_cases WHERE id=?').run(drop.id);
    }
    this.db.prepare('UPDATE crm_cases SET consumer_id=? WHERE consumer_id=?').run(keepId, dropId);
  },

  // ---------- чтение ----------
  crmListCases(f = {}) {
    guard(this, () => this.crmTick());
    let rows = this._crmLoad({ closed: f.closed === true });
    const q = lc(f.search).trim();
    if (q) rows = rows.filter((r) => lc(r.consumer_name).includes(q) || lc(r.email).includes(q) || lc(r.inn).includes(q) || lc(r.suppliers).includes(q));
    if (f.stage) rows = rows.filter((r) => r.stage === f.stage);
    if (f.assignee === '__none__') rows = rows.filter((r) => !r.assignee);
    else if (f.assignee) rows = rows.filter((r) => r.assignee === f.assignee);
    if (f.ao !== undefined && f.ao !== null && f.ao !== '') { const a = f.ao === '__none__' ? '' : String(f.ao); rows = rows.filter((r) => (a === '' ? !r.ao : r.ao.split(', ').includes(a))); }
    if (f.supplierId) rows = rows.filter((r) => r.supplier_ids.includes(Number(f.supplierId)));
    if (f.level) rows = rows.filter((r) => r.level === f.level);
    if (f.minDebt) rows = rows.filter((r) => r.total >= Number(f.minDebt));
    if (f.flag === 'overdue_tasks') rows = rows.filter((r) => r.overdue_tasks > 0);
    if (f.flag === 'claim_expired') rows = rows.filter((r) => r.claim_expired);
    if (f.flag === 'limitation') rows = rows.filter((r) => r.limitation.status === 'warn' || r.limitation.status === 'expired');
    if (f.flag === 'no_task') rows = rows.filter((r) => !r.open_tasks);
    if (f.flag === 'no_contacts') rows = rows.filter((r) => !r._ctx.hasEmail && !r._ctx.hasPhone);
    if (f.flag === 'high') rows = rows.filter((r) => r.level === 'high');
    if (f.flag === 'broken') rows = rows.filter((r) => r.broken_promises > 0 || r.plan_overdue);
    rows.sort((a, b) => b.score - a.score || b.total - a.total);
    return rows.map(({ _ctx, ...r }) => r);
  },
  crmAssignees() {
    const names = new Set();
    for (const r of this.db.prepare("SELECT DISTINCT assignee a FROM crm_cases WHERE assignee<>''").all()) names.add(r.a);
    for (const r of this.db.prepare("SELECT DISTINCT author a FROM crm_activities WHERE author<>''").all()) names.add(r.a);
    if (this.crmUser) names.add(this.crmUser);
    return [...names].sort((a, b) => a.localeCompare(b, 'ru'));
  },
  crmTimeline(caseId) {
    const cs = this.db.prepare('SELECT consumer_id FROM crm_cases WHERE id=?').get(caseId);
    if (!cs) return [];
    const acts = this.db.prepare('SELECT id,kind,outcome,text,amount,author,created_at,NULL updated_at,0 legacy FROM crm_activities WHERE case_id=?').all(caseId);
    const old = this.db.prepare("SELECT id,'note' kind,'' outcome,text,0 amount,'' author,created_at,updated_at,1 legacy FROM consumer_comments WHERE consumer_id=?").all(cs.consumer_id);
    return acts.concat(old).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.id - a.id));
  },
  /** Полная карточка дела. */
  crmGetCase(id, now = new Date()) {
    guard(this, () => this.crmTick({ now }));
    const cs = this._crmLoad({ ids: [id], closed: false, now })[0] || this._crmLoad({ ids: [id], closed: true, now })[0];
    if (!cs) throw new Error('Дело не найдено');
    const cfg = this.crmCfg();
    const ctx = cs._ctx;
    const { _ctx, ...view } = cs;
    const contracts = this.db.prepare(`SELECT k.id, k.contract_number, k.kp_number, k.premises_address, k.debt, k.penalty, s.name supplier FROM contracts k JOIN suppliers s ON s.id=k.supplier_id WHERE k.consumer_id=? ORDER BY k.debt+k.penalty DESC`).all(cs.consumer_id);
    const plans = this.db.prepare('SELECT * FROM crm_plans WHERE case_id=? ORDER BY id DESC').all(id).map((p) => ({ ...p, items: this.db.prepare('SELECT * FROM crm_plan_items WHERE plan_id=? ORDER BY due_date,id').all(p.id) }));
    const readiness = C.legalReadiness(ctx, now, cfg);
    return {
      ...view, contracts, timeline: this.crmTimeline(id),
      tasks: this.db.prepare("SELECT * FROM crm_tasks WHERE case_id=? ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, due_date, id").all(id),
      promises: this.db.prepare('SELECT * FROM crm_promises WHERE case_id=? ORDER BY id DESC').all(id), plans,
      claims: this.db.prepare(`SELECT se.created_at sent_at, se.status, se.recipient, cl.claim_ref, cl.total FROM sends se JOIN claims cl ON cl.id=se.claim_id JOIN contracts k ON k.id=cl.contract_id
        WHERE k.consumer_id=? AND se.status IN ('sent','queued','delivered','failed') ORDER BY se.id DESC`).all(cs.consumer_id),
      readiness, next_action: C.suggestNextAction(ctx, now), cfg,
    };
  },
  crmMessage(caseId, kind, now = new Date()) {
    const cs = this._crmLoad({ ids: [caseId], closed: false, now })[0] || this._crmLoad({ ids: [caseId], closed: true, now })[0];
    if (!cs) throw new Error('Дело не найдено');
    const payBy = C.addDays(C.isoDay(now), 7);
    return C.renderMessage(kind, { name: cs.consumer_name, total: cs.total, debt: cs.debt, penalty: cs.penalty, supplier: String(cs.suppliers || '').split(',')[0].trim(), contract: cs.contract, payBy, now });
  },

  // ---------- изменения ----------
  crmOpenCaseFor(consumerId, { assignee = '' } = {}) {
    if (!this.getConsumer(consumerId)) throw new Error('Потребитель не найден');
    const open = this._crmOpenCase(consumerId);
    if (open) return open.id;
    if (this._crmTotal(consumerId).total <= EPS) throw new Error('У потребителя нет задолженности — дело не нужно');
    const id = this.tx(() => this._crmCreate(consumerId, { assignee: assignee || this.crmUser || '', note: 'открыто вручную' }));
    this.audit('crm', id, 'open', `consumer=${consumerId}`);
    return id;
  },
  _crmCase(id) { const cs = this.db.prepare('SELECT * FROM crm_cases WHERE id=?').get(id); if (!cs) throw new Error('Дело не найдено'); return cs; },
  _crmOpenOnly(id) { const cs = this._crmCase(id); if (cs.closed_at) throw new Error('Дело закрыто. Откройте его заново, чтобы продолжить работу.'); return cs; },
  crmSetStage(id, stage, { note = '', force = false, now = new Date() } = {}) {
    if (!C.STAGE_IDS.includes(stage)) throw new Error('Неизвестная стадия');
    const cs = this._crmOpenOnly(id);
    if (cs.stage === stage) return false;
    if (stage === 'legal' && !force) {
      const full = this._crmLoad({ ids: [id], now })[0];
      const r = C.legalReadiness(full._ctx, now, this.crmCfg());
      if (!r.ready) {
        const miss = r.items.filter((i) => i.required && !i.ok).map((i) => i.label);
        const e = new Error(`Дело не готово к передаче юристам: ${miss.join('; ')}.`); e.code = 'NOT_READY'; throw e;
      }
    }
    this.tx(() => {
      this._crmMove(cs, stage, note);
      if (stage === 'legal') this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,?)')
        .run(id, 'legal', 'Подготовить пакет документов для суда', C.isoDay(now), 'legal-pack', cs.assignee);
    });
    this.audit('crm', id, 'stage', stage);
    return true;
  },
  crmCloseCase(id, reason, note = '') {
    if (!C.CLOSE_REASONS[reason]) throw new Error('Выберите причину закрытия');
    if ((reason === 'written_off' || reason === 'other') && !String(note).trim()) throw new Error('Для этой причины укажите комментарий');
    const cs = this._crmOpenOnly(id);
    this.tx(() => this._crmClose(cs, reason, String(note).trim()));
    this.audit('crm', id, 'close', reason);
    return true;
  },
  crmReopenCase(id) {
    const cs = this._crmCase(id);
    if (!cs.closed_at) return id;
    if (this._crmOpenCase(cs.consumer_id)) throw new Error('У потребителя уже есть открытое дело');
    const t = this._crmTotal(cs.consumer_id);
    this.tx(() => {
      this.db.prepare("UPDATE crm_cases SET closed_at=NULL,close_reason='',close_note='',last_total=?,stage='reminder',stage_changed_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(t.total, id);
      this._crmLog(id, 'system', 'Дело открыто повторно');
    });
    return id;
  },
  crmAssign(ids, assignee) {
    const a = String(assignee || '').trim();
    this.tx(() => {
      for (const id of [].concat(ids).map(Number)) {
        const cs = this.db.prepare('SELECT assignee FROM crm_cases WHERE id=?').get(id);
        if (!cs || cs.assignee === a) continue;
        this.db.prepare('UPDATE crm_cases SET assignee=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(a, id);
        this.db.prepare("UPDATE crm_tasks SET assignee=? WHERE case_id=? AND status='open'").run(a, id);
        this._crmLog(id, 'system', a ? `Ответственный: ${a}` : 'Ответственный снят');
      }
    });
    return true;
  },
  crmAddActivity(caseId, { kind, outcome = '', text = '' }) {
    if (!C.USER_ACTIVITY_KINDS.includes(kind)) throw new Error('Неизвестный вид взаимодействия');
    if (!String(text).trim() && !outcome) throw new Error('Опишите результат контакта');
    const cs = this._crmOpenOnly(caseId);
    this.tx(() => {
      this._crmLog(caseId, kind, String(text).trim(), { outcome });
      // первый реальный контакт переводит дело из «Выявлена» в «Напоминание»
      if (cs.stage === 'identified' && kind !== 'note') this._crmMove(cs, 'reminder', 'начата работа с должником');
    });
    return true;
  },
  crmAddTask(caseId, { title, due_date, kind = 'other', assignee }) {
    const t = String(title || '').trim();
    if (!t) throw new Error('Введите название задачи');
    if (!C.parseDate(due_date)) throw new Error('Укажите срок задачи');
    const cs = this._crmOpenOnly(caseId);
    return Number(this.db.prepare('INSERT INTO crm_tasks(case_id,kind,title,due_date,assignee) VALUES(?,?,?,?,?)')
      .run(caseId, C.TASK_KINDS[kind] ? kind : 'other', t, C.isoDay(C.parseDate(due_date)), assignee === undefined ? cs.assignee : String(assignee)).lastInsertRowid);
  },
  crmUpdateTask(id, patch = {}) {
    const t = this.db.prepare('SELECT * FROM crm_tasks WHERE id=?').get(id);
    if (!t) throw new Error('Задача не найдена');
    if (patch.status === 'done' || patch.status === 'cancelled') {
      this.db.prepare('UPDATE crm_tasks SET status=?,done_at=CURRENT_TIMESTAMP WHERE id=?').run(patch.status, id);
      if (patch.status === 'done') this._crmLog(t.case_id, 'task', `Задача выполнена: ${t.title}`);
    } else if (patch.status === 'open') this.db.prepare("UPDATE crm_tasks SET status='open',done_at=NULL WHERE id=?").run(id);
    if (patch.due_date) { if (!C.parseDate(patch.due_date)) throw new Error('Некорректный срок'); this.db.prepare('UPDATE crm_tasks SET due_date=? WHERE id=?').run(C.isoDay(C.parseDate(patch.due_date)), id); }
    if (patch.title && String(patch.title).trim()) this.db.prepare('UPDATE crm_tasks SET title=? WHERE id=?').run(String(patch.title).trim(), id);
    return true;
  },
  crmAddPromise(caseId, { promised_date, amount = 0, note = '' }) {
    if (!C.parseDate(promised_date)) throw new Error('Укажите дату обещания');
    const a = Number(amount) || 0; if (a < 0) throw new Error('Сумма не может быть отрицательной');
    const cs = this._crmOpenOnly(caseId);
    const day = C.isoDay(C.parseDate(promised_date));
    let id;
    this.tx(() => {
      id = Number(this.db.prepare('INSERT INTO crm_promises(case_id,promised_date,amount,note) VALUES(?,?,?,?)').run(caseId, day, a, String(note).trim()).lastInsertRowid);
      this._crmLog(caseId, 'promise', `Обещание оплатить до ${C.fmtRu(day)}${a > 0 ? ' — ' + C.fmtRub(a) + ' ₽' : ''}${note ? '. ' + String(note).trim() : ''}`);
      this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,?)').run(caseId, 'check_payment', 'Проверить оплату по обещанию', C.addDays(day, 1), `promise-check:${id}`, cs.assignee);
      if (['identified', 'reminder', 'claim_sent'].includes(cs.stage)) this._crmMove(cs, 'negotiation', 'получено обещание оплаты');
    });
    return id;
  },
  crmSetPromise(id, status) {
    if (!['kept', 'broken', 'cancelled'].includes(status)) throw new Error('Некорректный статус');
    const p = this.db.prepare('SELECT * FROM crm_promises WHERE id=?').get(id);
    if (!p) throw new Error('Обещание не найдено');
    this.db.prepare('UPDATE crm_promises SET status=?,resolved_at=CURRENT_TIMESTAMP WHERE id=?').run(status, id);
    this._crmLog(p.case_id, 'promise', `Обещание на ${C.fmtRu(p.promised_date)}: ${{ kept: 'выполнено', broken: 'не выполнено', cancelled: 'отменено' }[status]}`);
    return true;
  },
  crmCreatePlan(caseId, { total, count, firstDate, monthly = true, stepDays = 30, note = '' }) {
    const cs = this._crmOpenOnly(caseId);
    if (this.db.prepare("SELECT 1 FROM crm_plans WHERE case_id=? AND status='active'").get(caseId)) throw new Error('По делу уже действует график рассрочки. Отмените его, чтобы создать новый.');
    const live = this._crmTotal(cs.consumer_id).total;
    const sum = total === undefined || total === '' || total === null ? live : Number(total);
    const items = C.buildSchedule({ total: sum, count, firstDate, monthly, stepDays });
    let id;
    this.tx(() => {
      id = Number(this.db.prepare('INSERT INTO crm_plans(case_id,total,note) VALUES(?,?,?)').run(caseId, sum, String(note).trim()).lastInsertRowid);
      for (const it of items) this.db.prepare('INSERT INTO crm_plan_items(plan_id,due_date,amount) VALUES(?,?,?)').run(id, it.dueDate, it.amount);
      this._crmLog(caseId, 'plan', `Рассрочка: ${C.fmtRub(sum)} ₽, платежей ${items.length}, первый ${C.fmtRu(items[0].dueDate)}`);
      this.db.prepare('INSERT OR IGNORE INTO crm_tasks(case_id,kind,title,due_date,auto_key,assignee) VALUES(?,?,?,?,?,?)').run(caseId, 'check_payment', 'Проверить первый платёж по рассрочке', C.addDays(items[0].dueDate, 1), `plan-first:${id}`, cs.assignee);
      if (cs.stage !== 'legal') this._crmMove(cs, 'negotiation', 'согласован график рассрочки');
    });
    this.audit('crm', caseId, 'plan', `${sum} / ${items.length}`);
    return id;
  },
  crmCancelPlan(planId) {
    const p = this.db.prepare('SELECT * FROM crm_plans WHERE id=?').get(planId);
    if (!p || p.status !== 'active') throw new Error('Действующий график не найден');
    this.db.prepare("UPDATE crm_plans SET status='cancelled',closed_at=CURRENT_TIMESTAMP WHERE id=?").run(planId);
    this._crmLog(p.case_id, 'plan', 'График рассрочки отменён');
    return true;
  },
  /** Ручная отметка платежа по графику (если оплату нужно учесть до следующей загрузки реестра). */
  crmPayPlanItem(itemId) {
    const it = this.db.prepare('SELECT i.*, p.case_id FROM crm_plan_items i JOIN crm_plans p ON p.id=i.plan_id WHERE i.id=?').get(itemId);
    if (!it) throw new Error('Платёж не найден');
    if (it.status === 'paid') return true;   // повторный клик не должен дублировать запись об оплате в хронологии
    this.tx(() => {
      this.db.prepare("UPDATE crm_plan_items SET paid_amount=amount,status='paid',paid_at=CURRENT_TIMESTAMP WHERE id=?").run(itemId);
      this._crmLog(it.case_id, 'payment', `Платёж по рассрочке от ${C.fmtRu(it.due_date)} отмечен оплаченным вручную`, { amount: it.amount });
      if (!this.db.prepare("SELECT 1 FROM crm_plan_items WHERE plan_id=? AND status<>'paid'").get(it.plan_id)) {
        this.db.prepare("UPDATE crm_plans SET status='completed',closed_at=CURRENT_TIMESTAMP WHERE id=?").run(it.plan_id);
        this._crmLog(it.case_id, 'plan', 'График рассрочки выполнен полностью');
      }
    });
    return true;
  },

  /** Число просроченных и сегодняшних задач по открытым делам — для индикатора в меню. */
  crmBadge(now = new Date()) {
    const today = C.isoDay(now);
    const r = this.db.prepare("SELECT sum(CASE WHEN t.due_date < ? THEN 1 ELSE 0 END) overdue, sum(CASE WHEN t.due_date = ? THEN 1 ELSE 0 END) today FROM crm_tasks t JOIN crm_cases c ON c.id=t.case_id WHERE t.status='open' AND c.closed_at IS NULL").get(today, today);
    return { overdue: r.overdue || 0, today: r.today || 0 };
  },

  // ---------- рабочее место и дашборд ----------
  /** «Моя работа»: задачи по срокам и дела, требующие внимания. assignee пустой — все. */
  crmQueue({ assignee = '', now = new Date() } = {}) {
    guard(this, () => this.crmTick({ now }));
    const today = C.isoDay(now), week = C.addDays(today, 7);
    const cases = this._crmLoad({ now }).filter((c) => !assignee || c.assignee === assignee);
    const byId = new Map(cases.map((c) => [c.id, c]));
    const tasks = this.db.prepare("SELECT * FROM crm_tasks WHERE status='open' ORDER BY due_date,id").all()
      .filter((t) => byId.has(t.case_id)).map((t) => { const c = byId.get(t.case_id); return { ...t, consumer_name: c.consumer_name, total: c.total, level: c.level, stage: c.stage }; });
    const slim = ({ _ctx, ...r }) => r;
    const attention = {
      claimExpired: cases.filter((c) => c.claim_expired && c.stage === 'claim_sent').map(slim),
      brokenPlans: cases.filter((c) => c.plan_overdue || c.broken_promises).map(slim),
      limitation: cases.filter((c) => c.limitation.status === 'warn').map(slim),
      noNextStep: cases.filter((c) => !c.open_tasks && c.stage !== 'legal').map(slim).slice(0, 200),
      noContacts: cases.filter((c) => !c._ctx.hasEmail && !c._ctx.hasPhone).map(slim),
      highPriority: cases.filter((c) => c.level === 'high').slice(0, 50).map(slim),
    };
    return {
      overdue: tasks.filter((t) => t.due_date < today), today: tasks.filter((t) => t.due_date === today),
      week: tasks.filter((t) => t.due_date > today && t.due_date <= week), later: tasks.filter((t) => t.due_date > week).length, attention,
    };
  },
  crmDashboard({ days = 30, ao = '', now = new Date() } = {}) {
    guard(this, () => this.crmTick({ now }));
    let cases = this._crmLoad({ now });
    if (ao) { const a = ao === '__none__' ? '' : ao; cases = cases.filter((c) => (a === '' ? !c.ao : c.ao.split(', ').includes(a))); }
    const today = C.isoDay(now);
    const sum = (rows) => round2(rows.reduce((a, r) => a + r.total, 0));
    const byStage = C.STAGES.map((s) => { const r = cases.filter((c) => c.stage === s.id); return { stage: s.id, title: s.title, count: r.length, sum: sum(r) }; });
    const aging = C.AGING_BUCKETS.map((b) => { const r = cases.filter((c) => C.agingBucket(c.age_days).id === b.id); return { id: b.id, title: b.title, count: r.length, sum: sum(r) }; });
    const lw = cases.filter((c) => c.limitation.status === 'warn'), le = cases.filter((c) => c.limitation.status === 'expired');
    const ce = cases.filter((c) => c.claim_expired && c.stage === 'claim_sent');
    const since = C.addDays(today, -Math.max(1, Number(days) || 30));
    const sinceTs = `${since} 00:00:00`;
    const pay = this.db.prepare("SELECT coalesce(sum(amount),0) a, count(*) n FROM crm_activities WHERE kind='payment' AND created_at >= ?").get(sinceTs);
    const pr = this.db.prepare("SELECT status, count(*) n FROM crm_promises WHERE coalesce(resolved_at,created_at) >= ? AND status IN ('kept','broken') GROUP BY status").all(sinceTs);
    const kept = (pr.find((x) => x.status === 'kept') || { n: 0 }).n, broken = (pr.find((x) => x.status === 'broken') || { n: 0 }).n;
    const closed = this.db.prepare("SELECT close_reason r, count(*) n FROM crm_cases WHERE closed_at >= ? GROUP BY close_reason").all(sinceTs);
    const group = (keyFn) => { const m = new Map(); for (const c of cases) { for (const k of keyFn(c)) { const g = m.get(k) || { key: k, count: 0, sum: 0, overdueTasks: 0 }; g.count++; g.sum = round2(g.sum + c.total); g.overdueTasks += c.overdue_tasks; m.set(k, g); } } return [...m.values()].sort((a, b) => b.sum - a.sum); };
    return {
      days: Number(days) || 30, open: cases.length, inWork: sum(cases), levels: { high: cases.filter((c) => c.level === 'high').length, medium: cases.filter((c) => c.level === 'medium').length, low: cases.filter((c) => c.level === 'low').length },
      byStage, aging, limitation: { warn: { count: lw.length, sum: sum(lw) }, expired: { count: le.length, sum: sum(le) } }, claimExpired: { count: ce.length, sum: sum(ce) },
      tasks: { overdue: cases.reduce((a, c) => a + c.overdue_tasks, 0), noTask: cases.filter((c) => !c.open_tasks).length },
      collected: { amount: round2(pay.a), payments: pay.n }, promises: { kept, broken, rate: kept + broken ? Math.round((kept / (kept + broken)) * 100) : null },
      closed: closed.map((x) => ({ reason: x.r, title: C.CLOSE_REASONS[x.r] || x.r, count: x.n })),
      byAssignee: group((c) => [c.assignee || 'Не назначен']).map((g) => ({ assignee: g.key, count: g.count, sum: g.sum, overdueTasks: g.overdueTasks })),
      byAo: group((c) => (c.ao ? c.ao.split(', ') : ['Без АО'])).map((g) => ({ ao: g.key, count: g.count, sum: g.sum })),
    };
  },
};
