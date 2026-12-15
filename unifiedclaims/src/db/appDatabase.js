'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const SCHEMA = `
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS suppliers(
 id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, inn TEXT DEFAULT '', kpp TEXT DEFAULT '', ogrn TEXT DEFAULT '',
 legal_address TEXT DEFAULT '', bank_name TEXT DEFAULT '', bik TEXT DEFAULT '', corr_account TEXT DEFAULT '',
 payment_account TEXT DEFAULT '', phone TEXT DEFAULT '', email TEXT DEFAULT '', custom_fields TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS signatories(
 id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE, full_name TEXT NOT NULL,
 position TEXT DEFAULT '', authority TEXT DEFAULT '', signature_text TEXT DEFAULT '', is_default INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS consumers(
 id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, email TEXT DEFAULT '', phone TEXT DEFAULT '', notes TEXT DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS contracts(
 id INTEGER PRIMARY KEY, consumer_id INTEGER NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
 supplier_id INTEGER NOT NULL REFERENCES suppliers(id), contract_number TEXT NOT NULL DEFAULT '', kp_number TEXT NOT NULL DEFAULT '',
 premises_address TEXT DEFAULT '', external_id TEXT DEFAULT '',
 UNIQUE(consumer_id,supplier_id,contract_number,kp_number,external_id)
);
CREATE TABLE IF NOT EXISTS import_batches(
 id INTEGER PRIMARY KEY, file_name TEXT NOT NULL, imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, rows_total INTEGER DEFAULT 0,
 consumers_new INTEGER DEFAULT 0, suppliers_new INTEGER DEFAULT 0, contracts_new INTEGER DEFAULT 0, warnings TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS import_rows(
 id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE, row_number INTEGER NOT NULL,
 status TEXT NOT NULL, detail TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS claims(
 id INTEGER PRIMARY KEY, contract_id INTEGER NOT NULL REFERENCES contracts(id), batch_id INTEGER REFERENCES import_batches(id),
 debt REAL NOT NULL DEFAULT 0, penalty REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0, period TEXT DEFAULT '',
 status TEXT NOT NULL DEFAULT 'draft', document_docx TEXT DEFAULT '', document_pdf TEXT DEFAULT '',
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sends(
 id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL REFERENCES claims(id), recipient TEXT NOT NULL, outlook_entry_id TEXT DEFAULT '',
 status TEXT NOT NULL DEFAULT 'queued', error TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_consumers_email ON consumers(email);
CREATE INDEX IF NOT EXISTS idx_contracts_supplier ON contracts(supplier_id);
CREATE TABLE IF NOT EXISTS claim_signatories(
 id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
 full_name TEXT NOT NULL, position TEXT DEFAULT '', authority TEXT DEFAULT '', signature_text TEXT DEFAULT '', is_default INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS claim_events(
 id INTEGER PRIMARY KEY, claim_id INTEGER REFERENCES claims(id), event_type TEXT NOT NULL,
 details TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS templates(
 id INTEGER PRIMARY KEY, name TEXT NOT NULL, file_path TEXT NOT NULL, is_default INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS audit_log(
 id INTEGER PRIMARY KEY, entity_type TEXT NOT NULL, entity_id INTEGER, action TEXT NOT NULL,
 details TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS delivery_events(
 id INTEGER PRIMARY KEY, send_id INTEGER NOT NULL REFERENCES sends(id) ON DELETE CASCADE,
 event_type TEXT NOT NULL, subject TEXT DEFAULT '', received_at TEXT DEFAULT CURRENT_TIMESTAMP, details TEXT DEFAULT ''
);
`;

// Столбцы, добавленные после версии 1.0.0 (миграция выполняется при каждом открытии базы)
const MIGRATIONS = {
  claims: {
    signatory_id: 'INTEGER', previewed_at: 'TEXT', approved_at: 'TEXT', recipient_email: "TEXT DEFAULT ''", claim_ref: "TEXT DEFAULT ''",
    period_start: "TEXT DEFAULT ''", period_end: "TEXT DEFAULT ''", created_by: "TEXT DEFAULT ''",
  },
  suppliers: { ao: "TEXT DEFAULT ''", created_batch_id: 'INTEGER', template_id: 'INTEGER', mail_body: "TEXT DEFAULT ''", outlook_account: "TEXT DEFAULT ''", outlook_mode: "TEXT DEFAULT 'auto'" },
  sends: { sender: "TEXT DEFAULT ''", sent_at: "TEXT DEFAULT ''" },
  consumers: { inn: "TEXT DEFAULT ''", created_batch_id: 'INTEGER' },
  contracts: { batch_id: 'INTEGER', status: "TEXT DEFAULT ''", debt: 'REAL NOT NULL DEFAULT 0', penalty: 'REAL NOT NULL DEFAULT 0' },
  import_batches: { contracts_updated: 'INTEGER DEFAULT 0', state: "TEXT DEFAULT 'applied'", debt_total: 'REAL DEFAULT 0', details: "TEXT DEFAULT ''" },
};

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS supplier_districts(
 id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
 district TEXT NOT NULL COLLATE NOCASE UNIQUE
);
CREATE TABLE IF NOT EXISTS debt_lines(
 id INTEGER PRIMARY KEY, contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE, batch_id INTEGER,
 period TEXT DEFAULT '', service_name TEXT DEFAULT '', debt REAL NOT NULL DEFAULT 0, penalty REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_debt_lines_contract ON debt_lines(contract_id);
CREATE TABLE IF NOT EXISTS contract_snapshots(
 id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
 contract_id INTEGER, consumer_id INTEGER, consumer_name TEXT NOT NULL DEFAULT '', supplier_id INTEGER, supplier_name TEXT NOT NULL DEFAULT '',
 ao TEXT DEFAULT '', contract_number TEXT DEFAULT '', kp_number TEXT DEFAULT '', debt REAL NOT NULL DEFAULT 0, penalty REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_snap_batch ON contract_snapshots(batch_id);
CREATE INDEX IF NOT EXISTS ix_snap_contract ON contract_snapshots(contract_id,batch_id);
CREATE TABLE IF NOT EXISTS claim_lines(
 id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
 period TEXT DEFAULT '', service_name TEXT DEFAULT '', debt REAL NOT NULL DEFAULT 0, penalty REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_claim_lines_claim ON claim_lines(claim_id);
CREATE TABLE IF NOT EXISTS consumer_comments(
 id INTEGER PRIMARY KEY, consumer_id INTEGER NOT NULL REFERENCES consumers(id) ON DELETE CASCADE,
 text TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_consumer_comments ON consumer_comments(consumer_id);
-- Индексы по внешним ключам: без них каждый запрос «претензии договора», «отправки претензии» и т. п. сканировал всю таблицу
CREATE INDEX IF NOT EXISTS idx_claims_contract ON claims(contract_id);
CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status);
CREATE INDEX IF NOT EXISTS idx_claims_batch ON claims(batch_id);
CREATE INDEX IF NOT EXISTS idx_claims_ref ON claims(claim_ref);
CREATE INDEX IF NOT EXISTS idx_sends_claim ON sends(claim_id, status);
CREATE INDEX IF NOT EXISTS idx_claim_events_claim ON claim_events(claim_id);
CREATE INDEX IF NOT EXISTS idx_delivery_send ON delivery_events(send_id);
CREATE INDEX IF NOT EXISTS idx_contracts_consumer ON contracts(consumer_id);
CREATE INDEX IF NOT EXISTS idx_contracts_batch ON contracts(batch_id);
`;

const OPEN_CLAIM_STATUSES = ['draft', 'generated', 'previewed', 'approved'];
const EMAIL_RE = /^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const lc = (s) => String(s || '').toLowerCase();
const key = (s) => lc(s).replace(/ё/g, 'е');

function num(v, label) {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label || 'Сумма'}: введите неотрицательное число`);
  return n;
}

function parseRuDate(s) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(String(s || '').trim());
  return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : null;
}

// «01.07.2026 – 01.09.2026» по строкам задолженности
function periodRange(lines) {
  const ds = lines.map((l) => ({ d: parseRuDate(l.period), s: l.period })).filter((x) => x.d).sort((a, b) => a.d - b.d);
  if (!ds.length) return [...new Set(lines.map((l) => l.period).filter(Boolean))].join('; ');
  const a = ds[0].s, b = ds[ds.length - 1].s;
  return a === b ? a : `${a} – ${b}`;
}

// Номер претензии попадает в тему письма и по нему находятся отчёты о недоставке («Претензия <№> — …»): пробелы его ломают
function assertClaimRef(value) {
  const ref = String(value || '').trim();
  if (/\s/.test(ref)) throw new Error('Номер претензии не должен содержать пробелов (по нему программа находит отчёты о недоставке)');
  return ref;
}

function checkEmails(value) {
  const parts = String(value || '').split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
  const bad = parts.filter((p) => !EMAIL_RE.test(p));
  if (bad.length) throw new Error(`Некорректный email: ${bad.join(', ')}`);
  return parts.join('; ');
}

class AppError extends Error {
  constructor(message, code, extra) { super(message); this.code = code; Object.assign(this, extra || {}); }
}

class AppDatabase {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.function('rulower', (v) => (v === null || v === undefined ? '' : String(v).toLowerCase()));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    for (const [table, cols] of Object.entries(MIGRATIONS)) {
      const have = this.db.prepare(`PRAGMA table_info(${table})`).all().map((x) => x.name);
      for (const [name, ddl] of Object.entries(cols)) if (!have.includes(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
    this.db.exec(SCHEMA_V2);
    this.initCrm();
    this.healSentClaims();
    this.ensureBaselineSnapshot();
    this.db.pragma('foreign_keys = ON');
  }

  /**
   * Исправление данных после ошибки старых версий: предпросмотр отправленной претензии возвращал её в работу.
   * Если по претензии есть действующая отправка (sent / queued / delivered), она должна лежать в архиве «Отправленные».
   */
  healSentClaims() {
    const ids = this.db.prepare("SELECT id FROM claims WHERE status IN ('draft','generated','previewed','approved') AND id IN (SELECT claim_id FROM sends WHERE status IN ('sent','queued','delivered'))").all().map((x) => x.id);
    if (!ids.length) return 0;
    this.tx(() => {
      for (const id of ids) {
        this.db.prepare("UPDATE claims SET status='sent' WHERE id=?").run(id);
        this.event(id, 'restored', 'Претензия возвращена в архив «Отправленные»: письмо по ней уже уходило');
      }
    });
    return ids.length;
  }

  tx(fn) { return this.db.transaction(fn)(); }

  // SQLite lower() не понимает кириллицу, поэтому имена сравниваются в JS: карта «имя в нижнем регистре → id»
  _nameMap(table, col) {
    const m = new Map();
    for (const r of this.db.prepare(`SELECT id, ${col} AS n FROM ${table}`).all()) { const k = lc(r.n).replace(/ё/g, 'е'); if (!m.has(k)) m.set(k, r.id); }
    return m;
  }

  // ---------- сводка ----------
  dashboard() {
    const one = (sql) => this.db.prepare(sql).get().n;
    const byStatus = {};
    for (const r of this.db.prepare('SELECT status, count(*) n FROM claims GROUP BY status').all()) byStatus[r.status] = r.n;
    return {
      suppliers: one('SELECT count(*) n FROM suppliers'),
      consumers: one('SELECT count(*) n FROM consumers'),
      contracts: one('SELECT count(*) n FROM contracts'),
      missingEmail: one("SELECT count(*) n FROM consumers WHERE trim(coalesce(email,''))=''"),
      claims: one('SELECT count(*) n FROM claims'),
      debtTotal: round2(one('SELECT coalesce(sum(debt),0) n FROM contracts')),
      penaltyTotal: round2(one('SELECT coalesce(sum(penalty),0) n FROM contracts')),
      claimsByStatus: byStatus,
      sent: this.sentStats(),
    };
  }

  /** Сводка по направленным претензиям: количество, суммы, периоды, по дням и по поставщикам. */
  sentStats(now = new Date()) {
    const rows = this.db.prepare(`SELECT cl.id, cl.debt, cl.penalty, cl.total, s.name supplier, se.status send_status, se.created_at
      FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN suppliers s ON s.id=ct.supplier_id
      JOIN (SELECT claim_id, max(id) sid FROM sends WHERE status IN ('sent','queued','delivered') GROUP BY claim_id) lm ON lm.claim_id=cl.id
      JOIN sends se ON se.id=lm.sid WHERE cl.status='sent'`).all();
    const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const today = startOf(now);
    const byDay = new Map();
    for (let i = 29; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); byDay.set(dayKey(d), { day: dayKey(d), count: 0, amount: 0 }); }
    const agg = () => ({ count: 0, amount: 0 });
    const out = { count: 0, amount: 0, debt: 0, penalty: 0, queued: 0, today: agg(), week: agg(), month: agg(), byDay: [], bySupplier: [] };
    const sup = new Map();
    for (const r of rows) {
      const at = new Date(String(r.created_at).replace(' ', 'T') + 'Z');
      const age = Math.floor((today - startOf(at)) / 86400000);
      out.count++; out.amount += r.total; out.debt += r.debt; out.penalty += r.penalty;
      if (r.send_status === 'queued') out.queued++;
      if (age <= 0) { out.today.count++; out.today.amount += r.total; }
      if (age < 7) { out.week.count++; out.week.amount += r.total; }
      if (age < 30) { out.month.count++; out.month.amount += r.total; }
      const b = byDay.get(dayKey(at)); if (b) { b.count++; b.amount += r.total; }
      const x = sup.get(r.supplier) || { name: r.supplier, count: 0, amount: 0 }; x.count++; x.amount += r.total; sup.set(r.supplier, x);
    }
    for (const k of ['amount', 'debt', 'penalty']) out[k] = round2(out[k]);
    for (const k of ['today', 'week', 'month']) out[k].amount = round2(out[k].amount);
    out.byDay = [...byDay.values()].map((d) => ({ ...d, amount: round2(d.amount) }));
    out.bySupplier = [...sup.values()].map((x) => ({ ...x, amount: round2(x.amount) })).sort((a, b) => b.amount - a.amount).slice(0, 6);
    return out;
  }

  // ---------- поставщики ----------
  listSuppliers(filter = '') {
    const q = '%' + String(filter || '').trim().toLowerCase() + '%';
    const rows = this.db.prepare(`
      SELECT s.*, (SELECT count(*) FROM contracts ct WHERE ct.supplier_id=s.id) contracts_count,
             (SELECT count(DISTINCT ct.consumer_id) FROM contracts ct WHERE ct.supplier_id=s.id) consumers_count,
             (SELECT coalesce(sum(ct.debt+ct.penalty),0) FROM contracts ct WHERE ct.supplier_id=s.id) debt_total,
             (SELECT count(*) FROM claim_signatories g WHERE g.supplier_id=s.id) signatories_count,
             (SELECT t.name FROM templates t WHERE t.id=s.template_id) template_name,
             (SELECT group_concat(district, ', ') FROM supplier_districts d WHERE d.supplier_id=s.id) districts
      FROM suppliers s WHERE rulower(s.name) LIKE ? OR rulower(s.inn) LIKE ? OR rulower(s.legal_address) LIKE ? OR s.id IN (SELECT supplier_id FROM supplier_districts WHERE rulower(district) LIKE ?)
      ORDER BY rulower(s.name)`).all(q, q, q, q);
    return rows.map((x) => ({ ...x, custom_fields: JSON.parse(x.custom_fields || '{}') }));
  }

  getSupplier(id) {
    const s = this.db.prepare('SELECT * FROM suppliers WHERE id=?').get(id);
    if (!s) return null;
    s.custom_fields = JSON.parse(s.custom_fields || '{}');
    s.districts = this.db.prepare('SELECT district FROM supplier_districts WHERE supplier_id=? ORDER BY district').all(id).map((x) => x.district);
    s.signatories = this.getSupplierSignatories(id);
    return s;
  }

  saveSupplier(s) {
    const name = String(s.name || '').trim();
    if (!name) throw new Error('Укажите название поставщика');
    const dupId = this._nameMap('suppliers', 'name').get(key(name));
    if (dupId && Number(dupId) !== Number(s.id)) throw new Error(`Поставщик «${name}» уже есть в базе`);
    const f = (k) => String(s[k] || '').trim();
    const fields = JSON.stringify(s.custom_fields || {});
    const account = f('outlook_account');
    if (account && !EMAIL_RE.test(account)) throw new Error('Почта для отправки претензий: укажите один корректный адрес, например claims@company.ru');
    const mode = ['auto', 'account', 'shared'].includes(s.outlook_mode) ? s.outlook_mode : 'auto';
    const mailBody = String(s.mail_body || '').replace(/\r\n/g, '\n').trim();
    // одной транзакцией: раньше при конфликте района поставщик уже был создан, а пользователь видел ошибку
    return this.tx(() => {
      let id = s.id;
      if (id) {
        this.db.prepare(`UPDATE suppliers SET name=?,inn=?,kpp=?,ogrn=?,legal_address=?,bank_name=?,bik=?,corr_account=?,payment_account=?,phone=?,email=?,ao=?,custom_fields=?,mail_body=?,outlook_account=?,outlook_mode=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
          .run(name, f('inn'), f('kpp'), f('ogrn'), f('legal_address'), f('bank_name'), f('bik'), f('corr_account'), f('payment_account'), f('phone'), f('email'), f('ao'), fields, mailBody, account, mode, id);
        this.audit('supplier', id, 'update', name);
      } else {
        id = Number(this.db.prepare(`INSERT INTO suppliers(name,inn,kpp,ogrn,legal_address,bank_name,bik,corr_account,payment_account,phone,email,ao,custom_fields,mail_body,outlook_account,outlook_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(name, f('inn'), f('kpp'), f('ogrn'), f('legal_address'), f('bank_name'), f('bik'), f('corr_account'), f('payment_account'), f('phone'), f('email'), f('ao'), fields, mailBody, account, mode).lastInsertRowid);
        this.audit('supplier', id, 'create', name);
      }
      if (Array.isArray(s.districts)) this.setSupplierDistricts(id, s.districts);
      if (s.template_id !== undefined) this.db.prepare('UPDATE suppliers SET template_id=? WHERE id=?').run(s.template_id || null, id);
      return id;
    });
  }

  setSupplierDistricts(id, districts) {
    const list = [...new Set(districts.map((d) => String(d).trim()).filter(Boolean))];
    this.tx(() => {
      this.db.prepare('DELETE FROM supplier_districts WHERE supplier_id=?').run(id);
      const taken = this._districtKeys();
      const mine = new Set();
      for (const d of list) {
        const k = key(d);
        if (taken.has(k) || mine.has(k)) throw new Error(`Район «${d}» уже закреплён за другим поставщиком`);
        mine.add(k);
        this.db.prepare('INSERT INTO supplier_districts(supplier_id,district) VALUES(?,?)').run(id, d);
      }
    });
  }
  /** Карта «нормализованный район → поставщик». SQLite NOCASE не различает регистр кириллицы, поэтому сравнение делаем в JS. */
  _districtKeys() {
    const m = new Map();
    for (const r of this.db.prepare('SELECT supplier_id,district FROM supplier_districts').all()) m.set(key(r.district), r.supplier_id);
    return m;
  }

  supplierUsage(id) {
    const g = (sql) => this.db.prepare(sql).get(id).n;
    return {
      contracts: g('SELECT count(*) n FROM contracts WHERE supplier_id=?'),
      consumers: g('SELECT count(DISTINCT consumer_id) n FROM contracts WHERE supplier_id=?'),
      claims: g('SELECT count(*) n FROM claims WHERE contract_id IN (SELECT id FROM contracts WHERE supplier_id=?)'),
      sentClaims: g("SELECT count(*) n FROM claims WHERE status='sent' AND contract_id IN (SELECT id FROM contracts WHERE supplier_id=?)"),
    };
  }

  /**
   * Удаление поставщика.
   * mode 'block' (по умолчанию): только если нет договоров; 'reassign': договоры переносятся на targetId; 'cascade': удаляются договоры и претензии.
   * Если есть отправленные претензии, нужен force:true.
   */
  deleteSupplier(id, opts = {}) {
    const s = this.db.prepare('SELECT * FROM suppliers WHERE id=?').get(id);
    if (!s) throw new Error('Поставщик не найден');
    const u = this.supplierUsage(id);
    const mode = opts.mode || 'block';
    if (u.contracts && mode === 'block') throw new AppError(`У поставщика ${u.contracts} договоров. Выберите: перенести их другому поставщику или удалить вместе с договорами.`, 'IN_USE', { usage: u });
    if (mode === 'reassign') {
      if (!opts.targetId || Number(opts.targetId) === Number(id)) throw new Error('Выберите другого поставщика для переноса договоров');
      if (!this.db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(opts.targetId)) throw new Error('Поставщик для переноса не найден');
    }
    if (mode === 'cascade' && u.sentClaims && !opts.force) throw new AppError(`По поставщику есть отправленные претензии (${u.sentClaims}). Удаление сотрёт их историю.`, 'HAS_SENT', { usage: u });
    this.tx(() => {
      if (mode === 'reassign') {
        this._relocateContracts(this.db.prepare('SELECT id FROM contracts WHERE supplier_id=?').all(id).map((x) => x.id), 'supplier_id', opts.targetId);
        this.db.prepare('UPDATE supplier_districts SET supplier_id=? WHERE supplier_id=?').run(opts.targetId, id);
      }
      const left = this.db.prepare('SELECT id FROM contracts WHERE supplier_id=?').all(id).map((x) => x.id);
      this._deleteContracts(left);
      this.db.prepare('DELETE FROM suppliers WHERE id=?').run(id);
      this.audit('supplier', id, 'delete', `${s.name}; режим=${mode}; договоров=${u.contracts}`);
    });
    return true;
  }

  /**
   * Массовое удаление поставщиков.
   * mode 'unused' — только без договоров (остальные пропускаются); 'reassign' — договоры уходят targetId (он не должен быть среди удаляемых); 'cascade' — вместе с договорами.
   */
  deleteSuppliers(ids, opts = {}) {
    ids = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))];
    const mode = opts.mode || 'unused';
    if (mode === 'reassign' && ids.includes(Number(opts.targetId))) throw new Error('Поставщик для переноса не может быть среди удаляемых');
    const usage = ids.map((id) => ({ id, u: this.supplierUsage(id) }));
    const sent = usage.reduce((a, x) => a + x.u.sentClaims, 0);
    if (mode === 'cascade' && sent && !opts.force) throw new AppError(`Среди удаляемых поставщиков есть отправленные претензии (${sent}). Удаление сотрёт их историю.`, 'HAS_SENT', { sent });
    let deleted = 0; const skipped = [];
    this.tx(() => {
      for (const { id, u } of usage) {
        if (mode === 'unused' && u.contracts) { skipped.push(id); continue; }
        this.deleteSupplier(id, { mode: u.contracts ? mode : 'block', targetId: opts.targetId, force: true });
        deleted++;
      }
    });
    return { deleted, skipped: skipped.length };
  }

  // ---------- потребители ----------
  listConsumers(filter = '') {
    const opts = typeof filter === 'string' ? { search: filter } : (filter || {});
    const q = '%' + String(opts.search || '').trim().toLowerCase() + '%';
    const where = ['(rulower(c.full_name) LIKE ? OR rulower(c.email) LIKE ? OR rulower(c.inn) LIKE ? OR c.id IN (SELECT consumer_id FROM contracts WHERE rulower(kp_number) LIKE ? OR rulower(contract_number) LIKE ? OR rulower(premises_address) LIKE ?))'];
    const args = [q, q, q, q, q, q];
    if (opts.id) { where.push('c.id=?'); args.push(Number(opts.id)); }   // одна карточка без загрузки всего списка
    if (opts.supplierId) { where.push('c.id IN (SELECT consumer_id FROM contracts WHERE supplier_id=?)'); args.push(opts.supplierId); }
    if (opts.ao !== undefined && opts.ao !== null && opts.ao !== '') {
      where.push('c.id IN (SELECT ct2.consumer_id FROM contracts ct2 JOIN suppliers s2 ON s2.id=ct2.supplier_id WHERE trim(coalesce(s2.ao,\'\'))=?)');
      args.push(opts.ao === '__none__' ? '' : String(opts.ao));
    }
    if (opts.district) {
      where.push('c.id IN (SELECT ct3.consumer_id FROM contracts ct3 JOIN supplier_districts d3 ON d3.supplier_id=ct3.supplier_id WHERE d3.district=?)');
      args.push(String(opts.district));
    }
    if (opts.email === 'missing') where.push("trim(coalesce(c.email,''))=''");
    if (opts.email === 'valid') where.push("trim(coalesce(c.email,''))<>''");
    if (opts.withDebt) where.push('c.id IN (SELECT consumer_id FROM contracts WHERE debt+penalty>0)');
    return this.db.prepare(`
      SELECT c.*, count(ct.id) contracts_count, coalesce(sum(ct.debt),0) debt, coalesce(sum(ct.penalty),0) penalty,
             group_concat(DISTINCT s.name) suppliers,
             (SELECT max(se.created_at) FROM sends se JOIN claims cl ON cl.id=se.claim_id JOIN contracts k ON k.id=cl.contract_id
               WHERE k.consumer_id=c.id AND se.status IN ('sent','queued','delivered')) last_sent_at
      FROM consumers c LEFT JOIN contracts ct ON ct.consumer_id=c.id LEFT JOIN suppliers s ON s.id=ct.supplier_id
      WHERE ${where.join(' AND ')} GROUP BY c.id ORDER BY rulower(c.full_name)`).all(...args);
  }

  getConsumer(id) { return this.db.prepare('SELECT * FROM consumers WHERE id=?').get(id) || null; }

  saveConsumer(c) {
    const name = String(c.full_name || '').trim();
    if (!name) throw new Error('Укажите ФИО или наименование потребителя');
    const email = checkEmails(c.email);
    if (c.id) {
      this.db.prepare('UPDATE consumers SET full_name=?,email=?,phone=?,notes=?,inn=?,updated_at=CURRENT_TIMESTAMP WHERE id=?')
        .run(name, email, String(c.phone || '').trim(), String(c.notes || ''), String(c.inn || '').trim(), c.id);
      this.audit('consumer', c.id, 'update', name);
      return c.id;
    }
    const id = Number(this.db.prepare('INSERT INTO consumers(full_name,email,phone,notes,inn) VALUES(?,?,?,?,?)').run(name, email, String(c.phone || '').trim(), String(c.notes || ''), String(c.inn || '').trim()).lastInsertRowid);
    this.audit('consumer', id, 'create', name);
    return id;
  }

  consumerUsage(id) {
    const g = (sql) => this.db.prepare(sql).get(id).n;
    return {
      contracts: g('SELECT count(*) n FROM contracts WHERE consumer_id=?'),
      claims: g('SELECT count(*) n FROM claims WHERE contract_id IN (SELECT id FROM contracts WHERE consumer_id=?)'),
      sentClaims: g("SELECT count(*) n FROM claims WHERE status='sent' AND contract_id IN (SELECT id FROM contracts WHERE consumer_id=?)"),
    };
  }

  /** Удаление одного или нескольких потребителей вместе с договорами и претензиями. */
  deleteConsumers(ids, opts = {}) {
    ids = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number))];
    const sent = ids.reduce((a, id) => a + this.consumerUsage(id).sentClaims, 0);
    if (sent && !opts.force) throw new AppError(`Среди выбранных есть отправленные претензии (${sent}). Удаление сотрёт их историю.`, 'HAS_SENT', { sent });
    this.tx(() => {
      for (const id of ids) {
        const c = this.db.prepare('SELECT full_name FROM consumers WHERE id=?').get(id);
        if (!c) continue;
        this._deleteContracts(this.db.prepare('SELECT id FROM contracts WHERE consumer_id=?').all(id).map((x) => x.id));
        this.db.prepare('DELETE FROM consumers WHERE id=?').run(id);
        this.audit('consumer', id, 'delete', c.full_name);
      }
    });
    return ids.length;
  }
  deleteConsumer(id, opts) { return this.deleteConsumers([id], opts); }

  /** Слияние дублей: договоры переносятся на keepId, пустые поля заполняются. */
  mergeConsumers(keepId, dropIds) {
    dropIds = dropIds.map(Number).filter((x) => x !== Number(keepId));
    this.tx(() => {
      const keep = this.getConsumer(keepId);
      if (!keep) throw new Error('Основная карточка не найдена');
      for (const id of dropIds) {
        const d = this.getConsumer(id);
        if (!d) continue;
        this._relocateContracts(this.db.prepare('SELECT id FROM contracts WHERE consumer_id=?').all(id).map((x) => x.id), 'consumer_id', keepId);
        this.db.prepare('UPDATE consumer_comments SET consumer_id=? WHERE consumer_id=?').run(keepId, id);
        this.crmOnMerge(keepId, id);
        // адреса обеих карточек сохраняются (раньше email второй карточки терялся, если у основной он уже был)
        const mail = [...new Set(`${keep.email || ''};${d.email || ''}`.split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean))].join('; ');
        this.db.prepare("UPDATE consumers SET email=?, phone=CASE WHEN trim(coalesce(phone,''))='' THEN ? ELSE phone END, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(mail, d.phone || '', keepId);
        keep.email = mail;
        this.db.prepare('DELETE FROM consumers WHERE id=?').run(id);
        this.audit('consumer', keepId, 'merge', `«${d.full_name}» (#${id}) объединён с «${keep.full_name}»`);
      }
    });
    return true;
  }

  // ---------- договоры ----------
  listContracts(consumerId) {
    return this.db.prepare('SELECT ct.*,s.name supplier_name FROM contracts ct JOIN suppliers s ON s.id=ct.supplier_id WHERE ct.consumer_id=? ORDER BY s.name,ct.contract_number').all(consumerId);
  }

  saveContract(c) {
    if (!c.consumer_id || !c.supplier_id) throw new Error('Выберите потребителя и поставщика');
    if (!String(c.contract_number || '').trim() && !String(c.kp_number || '').trim()) throw new Error('Укажите номер договора или КП');
    const vals = [c.consumer_id, c.supplier_id, String(c.contract_number || '').trim(), String(c.kp_number || '').trim(), String(c.premises_address || '').trim(), String(c.external_id || '').trim()];
    try {
      if (c.id) {
        this.db.prepare('UPDATE contracts SET consumer_id=?,supplier_id=?,contract_number=?,kp_number=?,premises_address=?,external_id=? WHERE id=?').run(...vals, c.id);
        this.audit('contract', c.id, 'update', `${vals[2]} / ${vals[3]}`);
        return c.id;
      }
      const id = Number(this.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,premises_address,external_id) VALUES(?,?,?,?,?,?)').run(...vals).lastInsertRowid);
      this.audit('contract', id, 'create', `${vals[2]} / ${vals[3]}`);
      return id;
    } catch (e) {
      if (/UNIQUE/i.test(e.message)) throw new Error('Такой договор с этим КП и поставщиком у потребителя уже есть');
      throw e;
    }
  }
  addContract(c) { try { return this.saveContract(c) ? 1 : 0; } catch (e) { if (/уже есть/.test(e.message)) return 0; throw e; } }

  contractClaims(id) { return this.db.prepare('SELECT id,status FROM claims WHERE contract_id=?').all(id); }

  deleteContract(id, opts = {}) {
    const claims = this.contractClaims(id);
    if (claims.some((c) => c.status === 'sent') && !opts.force) throw new AppError('По договору есть отправленные претензии. Удаление сотрёт их историю.', 'HAS_SENT');
    this.tx(() => { this._deleteContracts([id]); this.audit('contract', id, 'delete', ''); });
    return true;
  }

  /**
   * Переносит договоры к другому потребителю/поставщику (col = 'consumer_id' | 'supplier_id').
   * Если у получателя уже есть договор с тем же ключом, договоры объединяются: претензии, их история и строки долга
   * переезжают на существующий договор, долг берётся наибольший. Ничего не удаляется вместе с претензиями.
   */
  _relocateContracts(ids, col, target) {
    for (const id of ids) {
      const ct = this.db.prepare('SELECT * FROM contracts WHERE id=?').get(id);
      if (!ct) continue;
      const k = { consumer_id: ct.consumer_id, supplier_id: ct.supplier_id, [col]: Number(target) };
      const twin = this.db.prepare('SELECT * FROM contracts WHERE consumer_id=? AND supplier_id=? AND contract_number=? AND kp_number=? AND external_id=? AND id<>?')
        .get(k.consumer_id, k.supplier_id, ct.contract_number, ct.kp_number, ct.external_id, id);
      if (!twin) { this.db.prepare(`UPDATE contracts SET ${col}=? WHERE id=?`).run(target, id); continue; }
      this.db.prepare('UPDATE claims SET contract_id=? WHERE contract_id=?').run(twin.id, id);
      if (!this.db.prepare('SELECT 1 FROM debt_lines WHERE contract_id=?').get(twin.id) || ct.debt > twin.debt) {
        this.db.prepare('DELETE FROM debt_lines WHERE contract_id=?').run(twin.id);
        this.db.prepare('UPDATE debt_lines SET contract_id=? WHERE contract_id=?').run(twin.id, id);
      }
      this.db.prepare('UPDATE contracts SET debt=max(debt,?),penalty=max(penalty,?) WHERE id=?').run(ct.debt, ct.penalty, twin.id);
      this.audit('contract', twin.id, 'merge', `Договор #${id} объединён с #${twin.id}; претензии перенесены`);
      this._deleteContracts([id]);
    }
  }

  _deleteContracts(ids) {
    for (const id of ids) {
      const claimIds = this.db.prepare('SELECT id FROM claims WHERE contract_id=?').all(id).map((x) => x.id);
      for (const cid of claimIds) {
        this.db.prepare('DELETE FROM delivery_events WHERE send_id IN (SELECT id FROM sends WHERE claim_id=?)').run(cid);
        this.db.prepare('DELETE FROM sends WHERE claim_id=?').run(cid);
        this.db.prepare('DELETE FROM claim_events WHERE claim_id=?').run(cid);
        this.db.prepare('DELETE FROM claim_lines WHERE claim_id=?').run(cid);
        this.db.prepare('DELETE FROM claims WHERE id=?').run(cid);
      }
      this.db.prepare('DELETE FROM debt_lines WHERE contract_id=?').run(id);
      this.db.prepare('DELETE FROM contracts WHERE id=?').run(id);
    }
  }

  debtLines(contractId) { return this.db.prepare('SELECT * FROM debt_lines WHERE contract_id=? ORDER BY id').all(contractId); }

  listAllContracts() {
    return this.db.prepare(`SELECT ct.*,c.full_name consumer_name,c.email consumer_email,c.phone consumer_phone,s.name supplier_name,s.inn,s.kpp,s.legal_address,s.bank_name,s.bik,s.corr_account,s.payment_account,
      (SELECT count(*) FROM claims cl WHERE cl.contract_id=ct.id AND cl.status IN ('draft','generated','previewed','approved')) open_claims
      FROM contracts ct JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id ORDER BY rulower(c.full_name)`).all();
  }

  // ---------- импорт ----------
  /**
   * Договоры, чей долг нужно обнулить при загрузке нового реестра: самого договора нет в новом реестре
   * (оплачен, даже если у потребителя остались другие договоры).
   * Затрагиваются только поставщики, которые есть в новом реестре, — реестр одного района не должен стирать долги других.
   */
  _staleDebtContracts(supplierIds, seenContractIds) {
    return this.db.prepare('SELECT id, consumer_id, supplier_id FROM contracts WHERE debt<>0 OR penalty<>0').all()
      .filter((r) => supplierIds.has(r.supplier_id) && !seenContractIds.has(r.id));
  }

  /** Сравнение плана с базой без записи: что будет создано, а что уже есть. */
  diffPlan(plan) {
    const seenContracts = new Set();
    const sm = this._nameMap('suppliers', 'name'), cm = this._nameMap('consumers', 'full_name');
    const findS = { get: (n) => (sm.has(key(n)) ? { id: sm.get(key(n)) } : undefined) };
    const findC = { get: (n) => (cm.has(key(n)) ? { id: cm.get(key(n)) } : undefined) };
    const supNew = plan.suppliers.filter((s) => !findS.get(s.name));
    const consNewKeys = new Set(plan.consumers.filter((c) => !findC.get(c.name)).map((c) => c.key));
    let contractsNew = 0, contractsExisting = 0;
    const qHit = this.db.prepare('SELECT id FROM contracts WHERE consumer_id=? AND supplier_id=? AND contract_number=? AND kp_number=? AND external_id=?');
    const rows = plan.contracts.map((ct) => {
      const s = findS.get(ct.supplier);
      const c = findC.get(ct.consumer);
      let exists = false;
      if (s && c) {
        const hit = qHit.get(c.id, s.id, ct.contract_number, ct.kp_number, ct.external_id);
        exists = !!hit;
        if (hit) seenContracts.add(hit.id);
      }
      if (exists) contractsExisting++; else contractsNew++;
      return { supplier: ct.supplier, consumer: ct.consumer, contract_number: ct.contract_number, kp_number: ct.kp_number, address: ct.premises_address, debt: ct.debt, penalty: ct.penalty, lines: ct.lines.length, state: exists ? 'update' : 'new', consumer_new: !c };
    });
    const planSup = new Set(plan.contracts.map((ct) => (findS.get(ct.supplier) || {}).id).filter(Boolean));
    const stale = this._staleDebtContracts(planSup, seenContracts);
    return {
      zeroed: { contracts: stale.length, consumers: new Set(stale.map((x) => x.consumer_id)).size },
      suppliersNew: supNew.length, suppliersExisting: plan.suppliers.length - supNew.length, supplierNames: plan.suppliers.map((s) => ({ name: s.name, isNew: !findS.get(s.name), source: s.source, districts: s.districts })),
      consumersNew: consNewKeys.size, consumersExisting: plan.consumers.length - consNewKeys.size,
      contractsNew, contractsExisting, rows,
    };
  }

  /** Запись плана в базу одной транзакцией. Заполненные Email/телефон не затираются. */
  applyPlan(plan, fileName) {
    return this.tx(() => {
      const batchId = Number(this.db.prepare('INSERT INTO import_batches(file_name,rows_total,warnings) VALUES(?,?,?)').run(fileName, plan.stats.rowsTotal, plan.warnings.map((w) => w.text).join('\n')).lastInsertRowid);
      let sNew = 0, cNew = 0, kNew = 0, kUpd = 0;
      const supId = new Map(), conId = new Map();
      const sMap = this._nameMap('suppliers', 'name'), cMap = this._nameMap('consumers', 'full_name');
      const log = this.db.prepare('INSERT INTO import_rows(batch_id,row_number,status,detail) VALUES(?,?,?,?)');

      for (const s of plan.suppliers) {
        let row = sMap.has(key(s.name)) ? { id: sMap.get(key(s.name)) } : undefined;
        const r = s.requisites || {};
        if (!row) {
          const id = Number(this.db.prepare(`INSERT INTO suppliers(name,inn,kpp,ogrn,legal_address,bank_name,bik,corr_account,payment_account,phone,email,ao,created_batch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(s.name, r.inn || '', r.kpp || '', r.ogrn || '', r.legal_address || '', r.bank_name || '', r.bik || '', r.corr_account || '', r.payment_account || '', r.phone || '', r.email || '', s.ao || '', batchId).lastInsertRowid);
          row = { id }; sNew++; sMap.set(key(s.name), id);
        } else {
          // Заполняем только пустые реквизиты
          for (const f of ['inn', 'kpp', 'ogrn', 'legal_address', 'bank_name', 'bik', 'corr_account', 'payment_account', 'phone', 'email']) {
            if (r[f]) this.db.prepare(`UPDATE suppliers SET ${f}=? WHERE id=? AND trim(coalesce(${f},''))=''`).run(r[f], row.id);
          }
          if (s.ao) this.db.prepare("UPDATE suppliers SET ao=? WHERE id=? AND trim(coalesce(ao,''))=''").run(s.ao, row.id);
        }
        supId.set(key(s.name), row.id);
        const dk = this._districtKeys();
        for (const d of s.districts || []) if (!dk.has(key(d))) this.db.prepare('INSERT INTO supplier_districts(supplier_id,district) VALUES(?,?)').run(row.id, d);
      }

      for (const c of plan.consumers) {
        let row = cMap.has(key(c.name)) ? { id: cMap.get(key(c.name)) } : undefined;
        if (!row) {
          const id = Number(this.db.prepare('INSERT INTO consumers(full_name,email,phone,inn,created_batch_id) VALUES(?,?,?,?,?)').run(c.name, c.email || '', c.phone || '', c.inn || '', batchId).lastInsertRowid);
          row = { id }; cNew++; cMap.set(key(c.name), id);
        } else {
          if (c.email) this.db.prepare("UPDATE consumers SET email=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND trim(coalesce(email,''))=''").run(c.email, row.id);
          if (c.phone) this.db.prepare("UPDATE consumers SET phone=? WHERE id=? AND trim(coalesce(phone,''))=''").run(c.phone, row.id);
          if (c.inn) this.db.prepare("UPDATE consumers SET inn=? WHERE id=? AND trim(coalesce(inn,''))=''").run(c.inn, row.id);
        }
        conId.set(c.key, row.id);
      }

      // запросы подготавливаются один раз, а не заново для каждой из тысяч строк реестра
      const qFind = this.db.prepare('SELECT id FROM contracts WHERE consumer_id=? AND supplier_id=? AND contract_number=? AND kp_number=? AND external_id=?');
      const qIns = this.db.prepare('INSERT INTO contracts(consumer_id,supplier_id,contract_number,kp_number,premises_address,external_id,batch_id,status,debt,penalty) VALUES(?,?,?,?,?,?,?,?,?,?)');
      const qUpd = this.db.prepare("UPDATE contracts SET debt=?,penalty=?,status=?,premises_address=CASE WHEN trim(coalesce(premises_address,''))='' THEN ? ELSE premises_address END WHERE id=?");
      const seenContracts = new Set();   // договоры, присутствующие в реестре
      const qDelLines = this.db.prepare('DELETE FROM debt_lines WHERE contract_id=?');
      const qCur = this.db.prepare('SELECT debt,penalty FROM contracts WHERE id=?');
      const qInsLine = this.db.prepare('INSERT INTO debt_lines(contract_id,batch_id,period,service_name,debt,penalty) VALUES(?,?,?,?,?,?)');
      for (const ct of plan.contracts) {
        const sid = supId.get(key(ct.supplier));
        const cid = conId.get(ct.consumerKey);
        let row = qFind.get(cid, sid, ct.contract_number, ct.kp_number, ct.external_id);
        if (!row) {
          const id = Number(qIns.run(cid, sid, ct.contract_number, ct.kp_number, ct.premises_address, ct.external_id, batchId, ct.status || '', ct.debt, ct.penalty).lastInsertRowid);
          row = { id }; kNew++;
        } else if (seenContracts.has(row.id)) {
          // тот же договор встретился в реестре повторно (другие строки услуг) — долг складывается, а не затирается
          const cur = qCur.get(row.id);
          qUpd.run(round2(cur.debt + ct.debt), round2(cur.penalty + ct.penalty), ct.status || '', ct.premises_address, row.id);
        } else {
          qUpd.run(ct.debt, ct.penalty, ct.status || '', ct.premises_address, row.id);
          kUpd++;
          // Реестр — актуальный снимок долга: строки услуг заменяются
          qDelLines.run(row.id);
        }
        seenContracts.add(row.id);
        for (const l of ct.lines) qInsLine.run(row.id, batchId, l.period, l.service, l.debt, l.penalty);
        for (const l of ct.lines.slice(0, 1)) log.run(batchId, l.row, 'ok', `${ct.consumer} · ${ct.contract_number}`);
      }
      for (const sk of plan.skipped) log.run(batchId, sk.row, 'skipped', sk.reason);

      // Договора нет в новом реестре — долг по нему закрыт: обнуляем долг, пени и строки услуг (только у поставщиков из этого реестра)
      const planSupIds = new Set(plan.contracts.map((ct) => supId.get(key(ct.supplier))).filter(Boolean));
      const stale = this._staleDebtContracts(planSupIds, seenContracts);
      const qZero = this.db.prepare('UPDATE contracts SET debt=0,penalty=0 WHERE id=?');
      for (const st of stale) { qZero.run(st.id); qDelLines.run(st.id); }
      const zeroedConsumers = new Set(stale.map((x) => x.consumer_id)).size;
      this.takeSnapshot(batchId);   // снимок долга для аналитики (хранится 1 год)
      this.crmSyncSafe();           // CRM: новые дела, оплаты, закрытие погашенных
      if (stale.length) this.audit('import', batchId, 'zero-debt', `Нет в новом реестре: потребителей ${zeroedConsumers}, договоров ${stale.length} — долг и пени обнулены`);

      this.db.prepare('UPDATE import_batches SET consumers_new=?,suppliers_new=?,contracts_new=?,contracts_updated=?,debt_total=?,details=? WHERE id=?')
        .run(cNew, sNew, kNew, kUpd, plan.stats.debtTotal, JSON.stringify({ registrySheet: plan.registrySheet, referenceSheet: plan.referenceSheet }), batchId);
      this.audit('import', batchId, 'import', `${fileName}: поставщиков +${sNew}, потребителей +${cNew}, договоров +${kNew}, обновлено ${kUpd}`);
      return { id: batchId, suppliersNew: sNew, consumersNew: cNew, contractsNew: kNew, contractsUpdated: kUpd, rows: plan.stats.rowsTotal, skipped: plan.skipped.length, zeroedContracts: stale.length, zeroedConsumers };
    });
  }

  listBatches() {
    return this.db.prepare(`SELECT b.*, (SELECT count(*) FROM contracts WHERE batch_id=b.id) contracts_alive FROM import_batches b ORDER BY b.id DESC LIMIT 100`).all();
  }

  /** Откат загрузки: удаляются договоры, потребители и поставщики, созданные этой партией (если на них нет претензий). */
  rollbackBatch(id, opts = {}) {
    const b = this.db.prepare('SELECT * FROM import_batches WHERE id=?').get(id);
    if (!b) throw new Error('Партия не найдена');
    if (b.state === 'rolled_back') throw new Error('Эта загрузка уже отменена');
    const contractIds = this.db.prepare('SELECT id FROM contracts WHERE batch_id=?').all(id).map((x) => x.id);
    const claims = contractIds.reduce((a, cid) => a + this.contractClaims(cid).length, 0);
    const sent = contractIds.reduce((a, cid) => a + this.contractClaims(cid).filter((c) => c.status === 'sent').length, 0);
    if (sent && !opts.force) throw new AppError(`По этой загрузке есть отправленные претензии (${sent}).`, 'HAS_SENT');
    this.tx(() => {
      this._deleteContracts(contractIds);
      this.db.prepare('DELETE FROM consumers WHERE created_batch_id=? AND id NOT IN (SELECT consumer_id FROM contracts)').run(id);
      this.db.prepare('DELETE FROM suppliers WHERE created_batch_id=? AND id NOT IN (SELECT supplier_id FROM contracts)').run(id);
      this.db.prepare("UPDATE import_batches SET state='rolled_back' WHERE id=?").run(id);
      this.audit('import', id, 'rollback', `${b.file_name}: договоров ${contractIds.length}, претензий ${claims}`);
    });
    return { contracts: contractIds.length, claims };
  }

  /** Полная очистка данных пользователя (поставщики, потребители, договоры, претензии). Шаблоны и настройки остаются. */
  wipeData() {
    this.tx(() => {
      for (const t of ['delivery_events', 'sends', 'claim_events', 'claim_lines', 'claims', 'debt_lines', 'contracts', 'consumer_comments', 'consumers', 'claim_signatories', 'signatories', 'supplier_districts', 'suppliers', 'import_rows', 'contract_snapshots', 'import_batches']) this.db.exec(`DELETE FROM ${t}`);
      this.audit('system', 0, 'wipe', 'Все данные очищены');
    });
  }

  // ---------- претензии ----------
  // Счётчики номеров только растут: id и номер претензии не используются повторно даже после удаления,
  // поэтому новая претензия никогда не затирает файлы и не «сливается» по номеру со старой.
  _seqGet(key) { const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return r ? Number(r.value) || 0 : 0; }
  _seqSet(key, v) { this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(v)); }
  _seqNext(key, floor) { const v = Math.max(this._seqGet(key), Number(floor) || 0) + 1; this._seqSet(key, v); return v; }
  /** Поднять счётчик id претензий не ниже n (например, по номерам уже существующих папок с файлами). */
  raiseClaimSeq(n) { const v = Number(n) || 0; if (v > this._seqGet('claim_id_seq')) this._seqSet('claim_id_seq', v); }

  nextClaimRef() {
    const r = this.db.prepare("SELECT max(CAST(claim_ref AS INTEGER)) m FROM claims WHERE claim_ref GLOB '[0-9]*'").get();
    return String(Math.max(this._seqGet('claim_ref_seq'), r && r.m ? r.m : 0) + 1);
  }

  listClaims(filter = {}) {
    const where = [], args = [];
    if (filter.status) { where.push('cl.status=?'); args.push(filter.status); }
    if (filter.supplierId) { where.push('ct.supplier_id=?'); args.push(filter.supplierId); }
    if (filter.search) { where.push('(rulower(c.full_name) LIKE ? OR rulower(ct.contract_number) LIKE ? OR rulower(ct.kp_number) LIKE ? OR rulower(cl.claim_ref) LIKE ? OR rulower(c.email) LIKE ?)'); const q = '%' + String(filter.search).toLowerCase() + '%'; args.push(q, q, q, q, q); }
    return this.db.prepare(`SELECT cl.*,ct.consumer_id,c.full_name consumer_name,c.email consumer_email,ct.contract_number,ct.kp_number,ct.premises_address,s.name supplier_name,ct.supplier_id,trim(coalesce(s.ao,'')) supplier_ao,
      (SELECT group_concat(d.district,'|') FROM supplier_districts d WHERE d.supplier_id=ct.supplier_id) supplier_districts,
      (SELECT max(se.created_at) FROM sends se WHERE se.claim_id=cl.id AND se.status IN ('sent','queued','delivered')) sent_at,
      (SELECT se.status FROM sends se WHERE se.claim_id=cl.id ORDER BY se.id DESC LIMIT 1) send_status
      FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY cl.id DESC`).all(...args);
  }

  createClaim(v) {
    const contract = this.db.prepare('SELECT * FROM contracts WHERE id=?').get(v.contract_id);
    if (!contract) throw new Error('Договорная связь не найдена');
    const lines = this.debtLines(contract.id);
    const useDefault = (x) => x === undefined || x === null || x === '';
    const debt = useDefault(v.debt) ? (lines.length || contract.debt ? contract.debt : 0) : num(v.debt, 'Основной долг');
    const penalty = useDefault(v.penalty) ? (lines.length || contract.penalty ? contract.penalty : 0) : num(v.penalty, 'Пени');
    const total = round2(debt + penalty);
    const period = v.period || periodRange(lines);
    const ref = this._uniqueRef(v.claim_ref) || this.nextClaimRef();
    return this.tx(() => {
      const maxId = (this.db.prepare('SELECT max(id) m FROM claims').get() || {}).m || 0;
      const newId = this._seqNext('claim_id_seq', maxId);
      if (/^\d+$/.test(String(ref)) && Number(ref) > this._seqGet('claim_ref_seq')) this._seqSet('claim_ref_seq', Number(ref));
      const r = this.db.prepare(`INSERT INTO claims(id,contract_id,debt,penalty,total,period,status,claim_ref,period_start,period_end,batch_id) VALUES(?,?,?,?,?,?,'draft',?,?,?,?)`)
        .run(newId, v.contract_id, round2(debt), round2(penalty), total, period, ref, v.period_start || '', v.period_end || '', lines[0] ? lines[0].batch_id : null);
      const id = Number(r.lastInsertRowid);
      // Если суммы введены вручную и не совпадают с реестром, строки услуг не копируем — иначе приложение к письму разойдётся с телом
      const manual = (!useDefault(v.debt) && Math.abs(round2(debt) - round2(contract.debt)) > 0.005)
        || (!useDefault(v.penalty) && Math.abs(round2(penalty) - round2(contract.penalty)) > 0.005);
      if (!manual) for (const l of lines) this.db.prepare('INSERT INTO claim_lines(claim_id,period,service_name,debt,penalty) VALUES(?,?,?,?,?)').run(id, l.period, l.service_name, l.debt, l.penalty);
      this.event(id, 'created', 'Черновик претензии создан');
      return id;
    });
  }

  /** Массовое создание: пропускает договоры без долга и с уже открытой претензией. */
  createClaimsBulk(contractIds) {
    const created = [], skipped = [];
    for (const cid of [...new Set(contractIds.map(Number))]) {
      const ct = this.db.prepare('SELECT * FROM contracts WHERE id=?').get(cid);
      if (!ct) { skipped.push({ contract_id: cid, reason: 'договор не найден' }); continue; }
      if (round2(ct.debt + ct.penalty) <= 0) { skipped.push({ contract_id: cid, reason: 'нет задолженности' }); continue; }
      const open = this.contractClaims(cid).filter((c) => OPEN_CLAIM_STATUSES.includes(c.status));
      if (open.length) { skipped.push({ contract_id: cid, reason: 'уже есть претензия в работе' }); continue; }
      created.push(this.createClaim({ contract_id: cid }));
    }
    return { created, skipped };
  }

  /** Номер претензии: без пробелов и уникальный (по нему сопоставляются отчёты о недоставке). */
  _uniqueRef(value, selfId = 0) {
    const ref = assertClaimRef(value);
    if (ref && this.db.prepare('SELECT 1 FROM claims WHERE claim_ref=? AND id<>?').get(ref, Number(selfId) || 0)) throw new Error(`Номер претензии «${ref}» уже используется. Укажите другой номер.`);
    return ref;
  }

  updateClaim(v) {
    const c = this.db.prepare('SELECT * FROM claims WHERE id=?').get(v.id);
    if (!c) throw new Error('Претензия не найдена');
    if (c.status === 'sent') throw new Error('Отправленную претензию изменить нельзя');
    const debt = num(v.debt, 'Основной долг'), penalty = num(v.penalty, 'Пени');
    const ref = this._uniqueRef(v.claim_ref, v.id);
    this.tx(() => {
      this.db.prepare("UPDATE claims SET debt=?,penalty=?,total=?,period=?,claim_ref=?,status='draft',previewed_at=NULL,approved_at=NULL,document_docx='',document_pdf='' WHERE id=?")
        .run(round2(debt), round2(penalty), round2(debt + penalty), v.period || '', ref, v.id);
      // Если суммы расходятся со строками услуг, строки удаляются (как и при ручном создании): иначе таблица в Word
      // и строка «Итого» покажут старые суммы, а текст письма — новые.
      const lines = this.claimLines(v.id);
      if (lines.length) {
        const sd = round2(lines.reduce((a, l) => a + l.debt, 0)), sp = round2(lines.reduce((a, l) => a + l.penalty, 0));
        if (Math.abs(sd - round2(debt)) > 0.005 || Math.abs(sp - round2(penalty)) > 0.005) {
          this.db.prepare('DELETE FROM claim_lines WHERE claim_id=?').run(v.id);
          this.event(v.id, 'updated', 'Суммы изменены вручную: строки услуг из реестра убраны, в документе одна итоговая строка');
        }
      }
      this.event(v.id, 'updated', 'Претензия изменена — требуется повторный предпросмотр');
    });
    return v.id;
  }

  deleteClaims(ids, opts = {}) {
    ids = ids.map(Number);
    const sent = ids.filter((id) => (this.db.prepare('SELECT status FROM claims WHERE id=?').get(id) || {}).status === 'sent');
    if (sent.length && !opts.force) throw new AppError(`Среди выбранных есть отправленные претензии (${sent.length}).`, 'HAS_SENT');
    this.tx(() => {
      for (const id of ids) {
        this.db.prepare('DELETE FROM delivery_events WHERE send_id IN (SELECT id FROM sends WHERE claim_id=?)').run(id);
        this.db.prepare('DELETE FROM sends WHERE claim_id=?').run(id);
        this.db.prepare('DELETE FROM claim_events WHERE claim_id=?').run(id);
        this.db.prepare('DELETE FROM claim_lines WHERE claim_id=?').run(id);
        this.db.prepare('DELETE FROM claims WHERE id=?').run(id);
        this.audit('claim', id, 'delete', '');
      }
    });
    return ids.length;
  }

  claimLines(id) { return this.db.prepare('SELECT * FROM claim_lines WHERE claim_id=? ORDER BY id').all(id); }

  getClaim(id) {
    return this.db.prepare(`SELECT cl.*,ct.consumer_id,ct.supplier_id,ct.contract_number,ct.kp_number,ct.premises_address,
      c.full_name consumer_name,c.email consumer_email,c.phone consumer_phone,c.notes consumer_notes,
      s.name supplier_name,s.ao supplier_ao,s.template_id supplier_template_id,s.inn,s.kpp,s.ogrn,s.legal_address,s.bank_name,s.bik,s.corr_account,s.payment_account,s.email supplier_email,s.phone supplier_phone,s.mail_body supplier_mail_body,s.outlook_account supplier_outlook_account,s.outlook_mode supplier_outlook_mode
      FROM claims cl JOIN contracts ct ON ct.id=cl.contract_id JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id WHERE cl.id=?`).get(id);
  }

  event(id, type, details = '') { this.db.prepare('INSERT INTO claim_events(claim_id,event_type,details) VALUES(?,?,?)').run(id, type, details); }
  claimEvents(id) { return this.db.prepare('SELECT * FROM claim_events WHERE claim_id=? ORDER BY id DESC').all(id); }

  setClaimFiles(id, docx, pdf) {
    this.db.prepare("UPDATE claims SET document_docx=?,document_pdf=?,status=CASE WHEN status IN ('previewed','approved','sent') THEN status ELSE 'generated' END WHERE id=?").run(docx || '', pdf || '', id);
    this.event(id, 'generated', pdf ? 'Созданы документы Word/PDF' : 'Создан документ Word');
  }
  markPreviewed(id) {
    this.db.prepare("UPDATE claims SET previewed_at=coalesce(previewed_at,CURRENT_TIMESTAMP),status=CASE WHEN status IN ('draft','generated','previewed') THEN 'previewed' ELSE status END WHERE id=?").run(id);
    const st = (this.getClaim(id) || {}).status;
    if (st !== 'sent') this.event(id, 'previewed', 'Пользователь открыл предпросмотр');
  }
  approveClaim(id) {
    const c = this.getClaim(id);
    if (!c || !c.previewed_at) throw new Error('Сначала откройте предпросмотр претензии');
    if (c.status === 'sent') throw new Error('Претензия уже отправлена');
    this.db.prepare("UPDATE claims SET approved_at=CURRENT_TIMESTAMP,status='approved' WHERE id=?").run(id);
    this.event(id, 'approved', 'Пользователь подтвердил претензию к отправке');
  }

  /** Массовое подтверждение: берутся претензии в работе (не отправленные и не подтверждённые). Отсутствующий просмотр засчитывается — пользователь подтверждает осознанно. */
  approveClaimsBulk(ids) {
    const approved = []; let skipped = 0;
    this.tx(() => {
      for (const id of [...new Set(ids.map(Number))]) {
        const c = this.db.prepare('SELECT status FROM claims WHERE id=?').get(id);
        if (!c || !['draft', 'generated', 'previewed'].includes(c.status)) { skipped++; continue; }
        this.db.prepare("UPDATE claims SET previewed_at=coalesce(previewed_at,CURRENT_TIMESTAMP),approved_at=CURRENT_TIMESTAMP,status='approved' WHERE id=?").run(id);
        this.event(id, 'approved', 'Массовое подтверждение к отправке');
        approved.push(id);
      }
    });
    return { approved, skipped };
  }

  getSupplierSignatories(supplierId) { return this.db.prepare('SELECT * FROM claim_signatories WHERE supplier_id=? ORDER BY is_default DESC,full_name').all(supplierId); }
  saveSignatory(v) {
    if (!String(v.full_name || '').trim()) throw new Error('Укажите ФИО подписанта');
    return this.tx(() => {
      let id = v.id;
      if (v.is_default) this.db.prepare('UPDATE claim_signatories SET is_default=0 WHERE supplier_id=?').run(v.supplier_id);
      if (id) this.db.prepare('UPDATE claim_signatories SET full_name=?,position=?,authority=?,signature_text=?,is_default=? WHERE id=?').run(v.full_name, v.position || '', v.authority || '', v.signature_text || '', v.is_default ? 1 : 0, id);
      else id = Number(this.db.prepare('INSERT INTO claim_signatories(supplier_id,full_name,position,authority,signature_text,is_default) VALUES(?,?,?,?,?,?)').run(v.supplier_id, v.full_name, v.position || '', v.authority || '', v.signature_text || '', v.is_default ? 1 : 0).lastInsertRowid);
      return id;
    });
  }
  deleteSignatory(id) { this.db.prepare('DELETE FROM claim_signatories WHERE id=?').run(id); this.db.prepare('UPDATE claims SET signatory_id=NULL WHERE signatory_id=?').run(id); return true; }
  setClaimSignatory(claimId, signatoryId) {
    const c = this.db.prepare('SELECT status,signatory_id FROM claims WHERE id=?').get(claimId);
    if (!c) throw new Error('Претензия не найдена');
    if (c.status === 'sent') throw new Error('У отправленной претензии подписанта изменить нельзя');
    if (Number(c.signatory_id || 0) === Number(signatoryId || 0)) return false;
    // Документы уже могли быть сформированы со старым подписантом — претензию нужно заново проверить и подтвердить
    this.db.prepare("UPDATE claims SET signatory_id=?,status='draft',previewed_at=NULL,approved_at=NULL,document_docx='',document_pdf='' WHERE id=?").run(signatoryId || null, claimId);
    this.event(claimId, 'signatory', 'Изменён подписант: документы нужно сформировать и подтвердить заново');
    return true;
  }

  // ---------- отправки ----------
  /** Проверка ДО обращения к Outlook: письмо по этой претензии этому получателю уже уходило? Бросает ошибку — письмо не отправляется. */
  assertNotSent(claimId, recipient) {
    const existing = this.db.prepare("SELECT id FROM sends WHERE claim_id=? AND lower(recipient)=lower(?) AND status IN ('sent','queued','delivered')").get(claimId, recipient);
    if (existing) throw new Error('Эта претензия уже отправлялась этому получателю. Повторная отправка заблокирована.');
  }
  /**
   * Запись отправки. opts.dispatched = true: письмо УЖЕ передано в Outlook, поэтому запись не должна падать
   * (иначе письмо ушло бы, а претензия осталась «неотправленной»). Обычный вызов (ручная отметка) проверяет дубль.
   */
  recordSend(claimId, recipient, entryId, status = 'sent', error = '', sender = '', opts = {}) {
    const dispatched = !!opts.dispatched;
    const c = this.getClaim(claimId);
    if (!c) throw new Error('Претензия не найдена');
    if (!dispatched && c.status !== 'approved') throw new Error('Отправка разрешена только после предпросмотра и подтверждения');
    if (!dispatched) this.assertNotSent(claimId, recipient);
    const existing = dispatched ? this.db.prepare("SELECT id FROM sends WHERE claim_id=? AND lower(recipient)=lower(?) AND status IN ('sent','queued','delivered') ORDER BY id DESC LIMIT 1").get(claimId, recipient) : null;
    // одной транзакцией: запись об отправке, статус претензии и событие не должны расходиться
    return this.tx(() => {
      let id;
      if (existing) { // письмо реально ушло ещё раз — не создаём дубль записи и не падаем
        id = existing.id;
        this.db.prepare('UPDATE sends SET status=?,error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, error || '', id);
      } else id = this.db.prepare('INSERT INTO sends(claim_id,recipient,outlook_entry_id,status,error,sender,sent_at) VALUES(?,?,?,?,?,?,?)').run(claimId, recipient, entryId || '', status, error || '', sender || '', /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(String(opts.sentAt || '')) ? opts.sentAt : '').lastInsertRowid;
      this.db.prepare("UPDATE claims SET status='sent' WHERE id=?").run(claimId);
      this.crmOnClaimSent(claimId);   // CRM: стадия «Претензия направлена» и задача проверить оплату
      this.event(claimId, 'sent', `Отправлено на ${recipient}${sender ? ' с ' + sender : ''}${status === 'queued' ? ' (в очереди Outlook)' : ''}`);
      return Number(id);
    });
  }

  // ---------- CRM потребителя: история и комментарии ----------
  /** История по потребителю: направленные претензии (подтягиваются автоматически) и комментарии пользователя. */
  consumerHistory(consumerId) {
    const sends = this.db.prepare(`SELECT se.id send_id,se.created_at sent_at,se.status send_status,se.recipient,se.sender,se.error,
        cl.id claim_id,cl.claim_ref,cl.debt,cl.penalty,cl.total,s.name supplier_name,ct.contract_number,ct.kp_number
      FROM sends se JOIN claims cl ON cl.id=se.claim_id JOIN contracts ct ON ct.id=cl.contract_id JOIN suppliers s ON s.id=ct.supplier_id
      WHERE ct.consumer_id=? AND se.status IN ('sent','queued','delivered','failed') ORDER BY se.id DESC`).all(consumerId);
    const comments = this.db.prepare('SELECT * FROM consumer_comments WHERE consumer_id=? ORDER BY id DESC').all(consumerId);
    return { sends, comments };
  }
  addConsumerComment(consumerId, text) {
    const t = String(text || '').trim();
    if (!t) throw new Error('Введите текст комментария');
    if (!this.getConsumer(consumerId)) throw new Error('Потребитель не найден');
    const id = Number(this.db.prepare('INSERT INTO consumer_comments(consumer_id,text) VALUES(?,?)').run(consumerId, t).lastInsertRowid);
    this.audit('consumer', consumerId, 'comment', t.slice(0, 200));
    return id;
  }
  updateConsumerComment(id, text) {
    const t = String(text || '').trim();
    if (!t) throw new Error('Комментарий не может быть пустым');
    this.db.prepare('UPDATE consumer_comments SET text=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(t, id);
    return true;
  }
  deleteConsumerComment(id) { this.db.prepare('DELETE FROM consumer_comments WHERE id=?').run(id); return true; }
  /** Разбивка по АО: сколько поставщиков и потребителей в каждом округе и какие в нём районы (пустой АО — «Без АО»). */
  aoStats() {
    const rows = this.db.prepare(`SELECT trim(coalesce(s.ao,'')) ao, count(DISTINCT s.id) suppliers, count(DISTINCT ct.consumer_id) consumers
      FROM suppliers s LEFT JOIN contracts ct ON ct.supplier_id=s.id GROUP BY trim(coalesce(s.ao,''))`).all();
    const dist = this.db.prepare(`SELECT trim(coalesce(s.ao,'')) ao, d.district FROM supplier_districts d JOIN suppliers s ON s.id=d.supplier_id ORDER BY rulower(d.district)`).all();
    const out = rows.map((r) => ({ ...r, districts: dist.filter((d) => d.ao === r.ao).map((d) => d.district) }));
    return out.sort((a, b) => (a.ao === '') - (b.ao === '') || a.ao.localeCompare(b.ao, 'ru', { numeric: true }));
  }
  /** Письмо, застрявшее в «Исходящих», всё-таки ушло. */
  markSendSent(claimId) {
    const r = this.db.prepare("SELECT id FROM sends WHERE claim_id=? AND status='queued' ORDER BY id DESC LIMIT 1").get(claimId);
    if (!r) return false;
    this.db.prepare("UPDATE sends SET status='sent',error='',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(r.id);
    this.event(claimId, 'sent', 'Письмо ушло из «Исходящих» Outlook');
    return true;
  }
  /** Письмо осталось в «Исходящих» Outlook и не ушло за отведённое время. */
  markSendQueued(claimId, note = 'Письмо осталось в «Исходящих» Outlook') {
    const r = this.db.prepare("SELECT id FROM sends WHERE claim_id=? AND status='sent' ORDER BY id DESC LIMIT 1").get(claimId);
    if (!r) return false;
    this.db.prepare("UPDATE sends SET status='queued',error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(note, r.id);
    this.event(claimId, 'queued', note);
    return true;
  }
  /**
   * Уведомление Outlook по отправленной претензии.
   * kind: bounced — не доставлено (претензия снова доступна к отправке), delivered — подтверждение доставки, delayed — задержка.
   * Возвращает 'applied' | 'duplicate' | 'unknown'.
   */
  applyDeliveryNotice({ claimRef, kind, subject = '', receivedAt = '', details = '' }) {
    const ref = String(claimRef || '').trim();
    const claim = ref ? this.db.prepare('SELECT id,status FROM claims WHERE claim_ref=? ORDER BY id DESC').all(ref)
      .map((c) => ({ ...c, send: this.db.prepare("SELECT * FROM sends WHERE claim_id=? AND status IN ('sent','queued','delivered','failed') ORDER BY id DESC LIMIT 1").get(c.id) })).find((c) => c.send) : null;
    if (!claim) return 'unknown';
    const send = claim.send;
    // Отчёт о недоставке часто приходит за секунды — раньше, чем программа записала отправку. Сравниваем с моментом Send() и даём запас 3 минуты.
    if (receivedAt) {
      const base = send.sent_at || send.created_at;
      const t0 = Date.parse(String(base).replace(' ', 'T') + 'Z'), t1 = Date.parse(String(receivedAt).replace(' ', 'T') + 'Z');
      if (Number.isFinite(t0) && Number.isFinite(t1) && t1 < t0 - 180000) return 'unknown';
    }
    const dup = this.db.prepare("SELECT id FROM delivery_events WHERE send_id=? AND event_type=? AND subject=? AND coalesce(received_at,'')=?").get(send.id, kind, subject, receivedAt || '');
    if (dup) return 'duplicate';
    this.tx(() => {
      this.db.prepare('INSERT INTO delivery_events(send_id,event_type,subject,received_at,details) VALUES(?,?,?,?,?)').run(send.id, kind, subject, receivedAt || null, details);
      if (kind === 'bounced') {
        this.db.prepare("UPDATE sends SET status='failed',error=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(String(details || subject).slice(0, 500), send.id);
        this.db.prepare("UPDATE claims SET status='approved' WHERE id=? AND status='sent'").run(claim.id);
        this.event(claim.id, 'bounced', `Письмо не доставлено: ${String(details || subject).slice(0, 300)}. Претензию можно отправить повторно.`);
        this.crmOnBounce(claim.id, String(details || subject));   // CRM: дело возвращается на «Напоминание», задача уточнить контакт
      } else if (kind === 'delivered' && send.status !== 'failed') {
        this.db.prepare("UPDATE sends SET status='delivered',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(send.id);
        this.event(claim.id, 'delivered', 'Доставка подтверждена');
        this.crmOnDelivered(claim.id);
      } else if (kind === 'delayed') this.event(claim.id, 'delayed', `Задержка доставки: ${subject}`);
    });
    return 'applied';
  }
  /** С какой даты искать уведомления: самое раннее письмо из ещё не подтверждённых (но не старше 60 дней). */
  noticeSince() {
    const r = this.db.prepare("SELECT min(coalesce(nullif(sent_at,''),created_at)) m FROM sends WHERE status IN ('sent','queued') AND created_at >= datetime('now','-60 days')").get();
    return r.m || null;
  }
  /** Сколько писем отправлено в Outlook за всё время (для панели статуса). */
  sentCount() { return this.db.prepare("SELECT count(*) n FROM sends WHERE status IN ('sent','queued','delivered')").get().n; }
  listSends() {
    return this.db.prepare(`SELECT se.*,cl.id claim_id,cl.claim_ref,ct.consumer_id,ct.supplier_id,c.full_name consumer_name,s.name supplier_name FROM sends se JOIN claims cl ON cl.id=se.claim_id
      JOIN contracts ct ON ct.id=cl.contract_id JOIN consumers c ON c.id=ct.consumer_id JOIN suppliers s ON s.id=ct.supplier_id ORDER BY se.id DESC`).all();
  }

  // ---------- шаблоны (бланки) ----------
  listTemplates() {
    return this.db.prepare('SELECT t.*, (SELECT count(*) FROM suppliers s WHERE s.template_id=t.id) suppliers_count FROM templates t ORDER BY t.is_default DESC, t.name').all();
  }
  getTemplate(id) { return this.db.prepare('SELECT * FROM templates WHERE id=?').get(id) || null; }
  addTemplate(name, filePath, makeDefault = false) {
    const id = Number(this.db.prepare('INSERT INTO templates(name,file_path,is_default) VALUES(?,?,0)').run(name, filePath).lastInsertRowid);
    if (makeDefault || !this.db.prepare('SELECT 1 FROM templates WHERE is_default=1').get()) this.setDefaultTemplate(id);
    return id;
  }
  setDefaultTemplate(id) { this.tx(() => { this.db.exec('UPDATE templates SET is_default=0'); this.db.prepare('UPDATE templates SET is_default=1 WHERE id=?').run(id); }); }
  renameTemplate(id, name) { this.db.prepare('UPDATE templates SET name=? WHERE id=?').run(name, id); }
  deleteTemplate(id) {
    this.db.prepare('UPDATE suppliers SET template_id=NULL WHERE template_id=?').run(id);
    this.db.prepare('DELETE FROM templates WHERE id=?').run(id);
    if (!this.db.prepare('SELECT 1 FROM templates WHERE is_default=1').get()) { const f = this.db.prepare('SELECT id FROM templates ORDER BY id LIMIT 1').get(); if (f) this.setDefaultTemplate(f.id); }
  }
  /** Привязка бланка к поставщику (null — использовать бланк по умолчанию). Старый личный бланк, который больше никому не нужен, возвращается для удаления файла. */
  setSupplierTemplate(supplierId, templateId) {
    const s = this.db.prepare('SELECT template_id FROM suppliers WHERE id=?').get(supplierId);
    if (!s) throw new Error('Поставщик не найден');
    if (templateId && !this.getTemplate(templateId)) throw new Error('Бланк не найден');
    this.db.prepare('UPDATE suppliers SET template_id=? WHERE id=?').run(templateId || null, supplierId);
    this.audit('supplier', supplierId, 'template', templateId ? `бланк #${templateId}` : 'бланк по умолчанию');
    const old = s.template_id;
    if (old && old !== templateId) {
      const t = this.getTemplate(old);
      const used = this.db.prepare('SELECT count(*) n FROM suppliers WHERE template_id=?').get(old).n;
      if (t && !t.is_default && !used) return t; // осиротевший бланк
    }
    return null;
  }
  /** Бланк для претензии: бланк поставщика → бланк по умолчанию. */
  resolveTemplate(supplierId) {
    const s = this.db.prepare('SELECT template_id FROM suppliers WHERE id=?').get(supplierId);
    if (s && s.template_id) { const t = this.getTemplate(s.template_id); if (t) return t; }
    return this.db.prepare('SELECT * FROM templates WHERE is_default=1').get() || null;
  }

  audit(entityType, entityId, action, details = '') { this.db.prepare('INSERT INTO audit_log(entity_type,entity_id,action,details) VALUES(?,?,?,?)').run(entityType, entityId, action, details); }
  auditList() { return this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 500').all(); }
  async backup(target) { await this.db.backup(target); return target; }
  close() { this.db.close(); }
}

module.exports = { AppDatabase, AppError, periodRange, round2 };

Object.assign(AppDatabase.prototype, require('./analytics'));
Object.assign(AppDatabase.prototype, require('./crm'));
Object.assign(AppDatabase.prototype, require('./insights'));
