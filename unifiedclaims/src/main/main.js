'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const PizZip = require('pizzip');
const { AppDatabase, AppError } = require('../db/appDatabase');
const { buildPlan, analyzeWorkbook } = require('../core/importer');
const { readTable, SUPPORTED } = require('./excelReader');
const { renderDocx, inspectDocx, docxToHtml } = require('../core/docxFill');
const { renderMailBody } = require('../core/mailText');
const os = require('node:os');

let db, dataDir, win;
let importSession = null; // { id, file, sheets }

// ---------- вспомогательное ----------
// timeoutMs: Word/Outlook иногда «зависают» на скрытом диалоге — без таймаута очередь встала бы навсегда
function ps(script, args = [], timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], { windowsHide: true });
    // setEncoding: иначе многобайтовый символ (кириллица), разрезанный границей чанков, превращается в «�»
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    let out = '', err = '', timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; try { p.kill(); } catch { /* уже завершён */ } }, timeoutMs) : null;
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new Error(`PowerShell не ответил за ${Math.round(timeoutMs / 1000)} с и был остановлен`));
      code === 0 ? resolve(out.trim()) : reject(new Error(err || out || `PowerShell завершился с кодом ${code}`));
    });
  });
}
// PowerShell не умеет читать файлы внутри app.asar, поэтому скрипты копируются в папку данных и запускаются оттуда
const scriptCache = new Map();   // имя → путь: скрипт копируется один раз за запуск, а не перед каждым письмом/PDF
function scriptPath(name) {
  if (scriptCache.has(name) && fs.existsSync(scriptCache.get(name))) return scriptCache.get(name);
  const dir = path.join(dataDir, 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(__dirname, '../../scripts', name);
  const dst = path.join(dir, name);
  // всегда свежая версия из установленного приложения; BOM нужен, чтобы Windows PowerShell 5 читал кириллицу
  fs.writeFileSync(dst, '\uFEFF' + fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, ''), 'utf8');
  scriptCache.set(name, dst);
  return dst;
}

// Запасной вариант для PDF без Word: LibreOffice, если установлен
function sofficePath() {
  const c = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env['LOCALAPPDATA']].filter(Boolean).map((b) => path.join(b, 'LibreOffice', 'program', 'soffice.exe'));
  return c.find((x) => fs.existsSync(x)) || '';
}
function libreOfficePdf(docx, pdf) {
  const exe = sofficePath();
  if (!exe) return Promise.reject(new Error('LibreOffice не найден'));
  return new Promise((resolve, reject) => {
    const outDir = path.dirname(pdf);
    // отдельный профиль: иначе при уже запущенном LibreOffice конвертация молча ничего не делает
    const profile = require('node:url').pathToFileURL(path.join(dataDir, 'lo-profile')).href;
    const p = spawn(exe, [`-env:UserInstallation=${profile}`, '--headless', '--convert-to', 'pdf', '--outdir', outDir, docx], { windowsHide: true });
    const timer = setTimeout(() => { try { p.kill(); } catch { /* уже завершён */ } }, 120000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => { clearTimeout(timer); const made = path.join(outDir, path.basename(docx, '.docx') + '.pdf'); if (fs.existsSync(made)) { if (made !== pdf) fs.renameSync(made, pdf); resolve(pdf); } else reject(new Error('LibreOffice не создал PDF')); });
  });
}
const safeName = (s) => {
  let t = String(s || 'claim').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100).replace(/[. ]+$/, '');
  if (!t || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(t)) t = '_' + t;
  return t;
};

// Обёртка IPC: ошибки возвращаются как данные, чтобы интерфейс видел текст и код
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try { return { ok: true, data: await fn(...args) }; }
    catch (e) { return { ok: false, error: e.message, code: e.code || '', usage: e.usage || null, sent: e.sent || 0 }; }
  });
}

async function makeBackup(label = '') {
  try {
    const dir = path.join(dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const day = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;   // локальная дата, а не UTC
    const name = label ? `unifiedclaims-${day}-${label}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}.sqlite` : `unifiedclaims-${day}.sqlite`;
    const target = path.join(dir, name);
    if (!fs.existsSync(target)) await db.backup(target);
    // ежедневные (60 шт.) и служебные «перед удалением/импортом» (40 шт.) хранятся раздельно, чтобы одни не вытесняли другие
    const files = fs.readdirSync(dir).filter((x) => x.endsWith('.sqlite')).sort();
    const daily = files.filter((f) => /^unifiedclaims-\d{4}-\d\d-\d\d\.sqlite$/.test(f));
    const labeled = files.filter((f) => !daily.includes(f));
    for (const f of [...daily.slice(0, -60), ...labeled.slice(0, -40)]) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* файл занят */ } }
    return target;
  } catch (e) { console.error('Backup error', e); return ''; }
}

function readTemplateBuffer(t) {
  if (!t || !fs.existsSync(t.file_path)) throw new Error('Файл бланка не найден. Добавьте бланк на вкладке «Бланки».');
  return fs.readFileSync(t.file_path);
}

function pickSignatory(c) {
  const sigs = db.getSupplierSignatories(c.supplier_id);
  return sigs.find((x) => x.id === c.signatory_id) || sigs.find((x) => x.is_default) || sigs[0] || null;
}

function buildClaimDocx(id) {
  const c = db.getClaim(id);
  if (!c) throw new Error('Претензия не найдена');
  const tpl = db.resolveTemplate(c.supplier_id);
  if (!tpl) throw new Error('Не выбран бланк претензии. Добавьте его на вкладке «Бланки».');
  const res = renderDocx(readTemplateBuffer(tpl), c, db.claimLines(id), pickSignatory(c), PizZip);
  return { claim: c, template: tpl, ...res };
}

// ---------- окно ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1480, height: 940, minWidth: 1100, minHeight: 700, backgroundColor: '#f4f4f4', title: 'Единая досудебная работа', icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // интерфейс не должен ни открывать новые окна, ни уходить на внешние адреса
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

// ---------- сводка ----------
handle('dashboard', () => db.dashboard());
handle('data:folder', () => shell.openPath(dataDir));
handle('audit:list', () => db.auditList());

// ---------- поставщики ----------
handle('ao:stats', () => db.aoStats());
handle('suppliers:list', (q) => db.listSuppliers(q || ''));
handle('suppliers:get', (id) => db.getSupplier(id));
handle('suppliers:save', (v) => db.saveSupplier(v));
handle('suppliers:usage', (id) => db.supplierUsage(id));
handle('suppliers:delete', async (v) => { await makeBackup('before-delete'); return db.deleteSupplier(v.id, v); });
handle('signatories:save', (v) => db.saveSignatory(v));
handle('signatories:delete', (id) => db.deleteSignatory(id));

// ---------- потребители и договоры ----------
handle('consumers:list', (opts) => db.listConsumers(opts || {}));
handle('consumers:save', (v) => db.saveConsumer(v));
handle('consumers:usage', (id) => db.consumerUsage(id));
handle('consumers:history', (id) => db.consumerHistory(id));
handle('consumers:comment-add', (v) => db.addConsumerComment(v.consumer_id, v.text));
handle('consumers:comment-update', (v) => db.updateConsumerComment(v.id, v.text));
handle('consumers:comment-delete', (id) => db.deleteConsumerComment(id));
handle('consumers:delete', async (v) => { await makeBackup('before-delete'); return db.deleteConsumers(v.ids, v); });
handle('consumers:merge', async (v) => { await makeBackup('before-merge'); return db.mergeConsumers(v.keepId, v.dropIds); });
handle('contracts:list', (id) => db.listContracts(id));
handle('contracts:all', () => db.listAllContracts());
handle('contracts:save', (v) => db.saveContract(v));
handle('contracts:delete', async (v) => { await makeBackup('before-delete'); return db.deleteContract(v.id, v); });
handle('contracts:lines', (id) => db.debtLines(id));

// ---------- CRM: дела должников ----------
handle('crm:meta', () => { const C = require('../core/crm'); return { stages: C.STAGES, closeReasons: C.CLOSE_REASONS, activityKinds: C.ACTIVITY_KINDS, userKinds: C.USER_ACTIVITY_KINDS, callOutcomes: C.CALL_OUTCOMES, taskKinds: C.TASK_KINDS, messageKinds: C.MESSAGE_KINDS, levels: C.PRIORITY_LEVELS, defaults: C.DEFAULT_CFG }; });
handle('crm:dashboard', (o) => db.crmDashboard(o || {}));
handle('crm:queue', (o) => db.crmQueue(o || {}));
handle('crm:badge', () => db.crmBadge());
handle('crm:cases', (f) => db.crmListCases(f || {}));
handle('crm:case', (id) => db.crmGetCase(id));
handle('crm:assignees', () => db.crmAssignees());
handle('crm:me', () => db.crmUser);
handle('crm:open', (v) => db.crmOpenCaseFor(v.consumerId, v));
handle('crm:stage', (v) => db.crmSetStage(v.id, v.stage, v));
handle('crm:close', (v) => db.crmCloseCase(v.id, v.reason, v.note));
handle('crm:reopen', (id) => db.crmReopenCase(id));
handle('crm:assign', (v) => db.crmAssign(v.ids, v.assignee));
handle('crm:activity', (v) => db.crmAddActivity(v.caseId, v));
handle('crm:task-add', (v) => db.crmAddTask(v.caseId, v));
handle('crm:task-update', (v) => db.crmUpdateTask(v.id, v));
handle('crm:promise-add', (v) => db.crmAddPromise(v.caseId, v));
handle('crm:promise-set', (v) => db.crmSetPromise(v.id, v.status));
handle('crm:plan-create', (v) => db.crmCreatePlan(v.caseId, v));
handle('crm:plan-cancel', (id) => db.crmCancelPlan(id));
handle('crm:plan-pay', (id) => db.crmPayPlanItem(id));
handle('crm:message', (v) => db.crmMessage(v.caseId, v.kind));
handle('crm:cfg', () => db.crmCfg());
handle('crm:cfg-save', (v) => db.crmSetCfg(v || {}));
handle('crm:sync', () => db.crmSync({ openNew: true }));

// ---------- импорт: выбор файла → предпросмотр → запись ----------
function sheetSummaries(sheets, analysis) {
  return analysis.sheets.map((a) => {
    const rows = sheets.find((s) => s.name === a.name).rows;
    const start = a.headerRow + 1;
    return {
      name: a.name, role: a.role, rowCount: a.rowCount, dataRows: a.dataRows, headerRow: a.headerRow, headers: a.headers,
      mapping: a.mapping, registryMapping: a.registryMapping, referenceMapping: a.referenceMapping,
      registryHeaders: (rows[a.registryHeaderRow] || []).map((x) => String(x ?? '')),
      referenceHeaders: (rows[a.referenceHeaderRow] || []).map((x) => String(x ?? '')),
      sample: rows.slice(start, start + 6).map((r) => r.map((v) => (v instanceof Date ? v.toLocaleDateString('ru-RU') : String(v ?? '')))),
    };
  });
}

handle('import:pick', async (filePath) => {
  let file = filePath;
  if (!file) {
    const picked = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      filters: [{ name: 'Таблицы (Excel, CSV, ODS)', extensions: SUPPORTED.map((x) => x.slice(1)) }, { name: 'Все файлы', extensions: ['*'] }],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    file = picked.filePaths[0];
  }
  const sheets = readTable(file);
  const analysis = analyzeWorkbook(sheets);
  importSession = { file, fileName: path.basename(file), sheets };
  return { fileName: importSession.fileName, analysis: { registrySheet: analysis.registrySheet, referenceSheet: analysis.referenceSheet }, sheets: sheetSummaries(sheets, analysis), suppliers: db.listSuppliers().map((s) => ({ id: s.id, name: s.name })) };
});

function planView(plan, options) {
  const diff = db.diffPlan(plan);
  return {
    stats: plan.stats, warnings: plan.warnings, unresolvedDistricts: plan.unresolvedDistricts,
    registrySheet: plan.registrySheet, referenceSheet: plan.referenceSheet, mapping: plan.mapping, headers: plan.headers, refInfo: plan.refInfo ? { sheet: plan.refInfo.sheet, rows: plan.refInfo.rows, headers: plan.refInfo.headers, mapping: plan.refInfo.mapping } : null,
    diff: { zeroed: diff.zeroed, suppliersNew: diff.suppliersNew, suppliersExisting: diff.suppliersExisting, consumersNew: diff.consumersNew, consumersExisting: diff.consumersExisting, contractsNew: diff.contractsNew, contractsExisting: diff.contractsExisting, supplierNames: diff.supplierNames },
    rows: diff.rows.slice(0, 400), rowsTotal: diff.rows.length, skipped: plan.skipped.slice(0, 200), skippedTotal: plan.skipped.length,
    consumersPreview: plan.consumers.slice(0, 200).map((c) => ({ name: c.name, email: c.email })),
  };
}
handle('import:plan', (options) => {
  if (!importSession) throw new Error('Сначала выберите файл');
  return planView(buildPlan(importSession.sheets, options || {}), options);
});
handle('import:commit', async (options) => {
  if (!importSession) throw new Error('Сначала выберите файл');
  const plan = buildPlan(importSession.sheets, options || {});
  if (!plan.contracts.length) throw new Error('Нет данных для импорта: проверьте поставщика и столбцы.');
  await makeBackup('before-import');
  const r = db.applyPlan(plan, importSession.fileName);
  importSession = null;
  return r;
});
handle('import:batches', () => db.listBatches());
handle('import:rollback', async (v) => { await makeBackup('before-rollback'); return db.rollbackBatch(v.id, v); });
handle('data:wipe', async () => { await makeBackup('before-wipe'); db.wipeData(); return true; });

// ---------- претензии ----------
handle('claims:list', (f) => db.listClaims(f || {}).map((c) => ({ ...c, docs_ready: claimDocsReady(c) })));
handle('claims:get', (id) => {
  const claim = db.getClaim(id);
  if (!claim) throw new Error('Претензия не найдена');
  return { claim, lines: db.claimLines(id), events: db.claimEvents(id), signatories: db.getSupplierSignatories(claim.supplier_id) };
});
handle('claims:create', (v) => db.createClaim(v));
handle('claims:bulk', (ids) => db.createClaimsBulk(ids));
handle('claims:update', (v) => db.updateClaim(v));
handle('claims:delete', (v) => db.deleteClaims(v.ids, v));
handle('claims:set-signatory', (v) => db.setClaimSignatory(v.claim_id, v.signatory_id));
handle('claims:signatories', (id) => db.getSupplierSignatories(id));

// ---------- Формирование Word/PDF ----------
// Быстро: все .docx собираются сразу, а Word для PDF запускается ОДИН раз на всю партию
// (раньше на каждую претензию заново запускались PowerShell и Word — это занимало секунды на файл).
const GEN_CHUNK = 20;   // сколько претензий обрабатывается за один запуск Word (между партиями можно поставить паузу)

function prepareClaim(id) {
  // Отправленная претензия — юридически значимый документ: её файлы не пересоздаются и не перезаписываются.
  const existing = db.getClaim(id);
  if (existing && existing.status === 'sent' && existing.document_docx && fs.existsSync(existing.document_docx)) {
    return { id, kept: true, docx: existing.document_docx, pdf: existing.document_pdf || '', missing: [] };
  }
  const { claim, buffer, missing } = buildClaimDocx(id);
  const dir = path.join(dataDir, 'claims', String(id));
  fs.mkdirSync(dir, { recursive: true });
  const base = `${safeName(claim.consumer_name)}-${id}`;
  const docx = path.join(dir, base + '.docx');
  fs.writeFileSync(docx, buffer);
  return { id, docx, pdf: path.join(dir, base + '.pdf'), missing };
}

// items: [{ id, docx, pdf }]; onDone(id, текстОшибкиИлиNull) вызывается по мере готовности каждого файла
async function toPdfBatch(items, onDone) {
  const settled = new Set(), wordErr = {};
  let wordFatal = '';
  const jobFile = path.join(os.tmpdir(), `uc-pdf-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(jobFile, JSON.stringify({ items: items.map(({ id, docx, pdf }) => ({ id, docx, pdf })) }), 'utf8');
  try {
    await psStream(scriptPath('word-batch-pdf.ps1'), [jobFile], (line) => {
      const parts = line.split('|'), tag = parts[0], id = Number(parts[1]);
      if (tag === 'OK' && !settled.has(id)) { settled.add(id); onDone(id, null); }
      else if (tag === 'ERROR' && parts[1] !== '*' && Number.isFinite(id)) wordErr[id] = parts.slice(2).join('|');
      else if (tag === 'FATAL') wordFatal = parts.slice(1).join('|');
    }, 90000 + 25000 * items.length);
  } catch (e) { wordFatal = wordFatal || firstLine(e); }
  finally { try { fs.unlinkSync(jobFile); } catch { /* временный файл */ } }
  // Что Word не сделал — пробуем LibreOffice (если установлен); Word повторно не запускаем
  for (const it of items) {
    if (settled.has(it.id)) continue;
    const werr = wordErr[it.id] || wordFatal || 'Word не вернул результат';
    settled.add(it.id);
    let err = null;
    if (sofficePath()) { try { await libreOfficePdf(it.docx, it.pdf); } catch { err = `Причина (Word): ${werr}. LibreOffice тоже не справился.`; } }
    else err = `Причина (Word): ${werr}. Для PDF нужен установленный Microsoft Word (или LibreOffice).`;
    onDone(it.id, err);
  }
}

// onEach(id, результат, ошибка): результат = { docx, pdf, warning, missing }; ошибка — если Word-документ собрать не удалось
async function generateClaims(ids, onEach) {
  const prepared = [];
  for (const id of ids) {
    try {
      const p = prepareClaim(id);
      if (p.kept) onEach(id, { docx: p.docx, pdf: p.pdf, warning: '', missing: [], kept: true });
      else prepared.push(p);
    } catch (e) { onEach(id, null, e); }
  }
  if (!prepared.length) return;
  const byId = new Map(prepared.map((p) => [p.id, p]));
  await toPdfBatch(prepared, (id, err) => {
    const p = byId.get(id);
    const pdf = err ? '' : p.pdf;
    try { db.setClaimFiles(id, p.docx, pdf); } catch (e) { err = err || firstLine(e); }
    onEach(id, { docx: p.docx, pdf, warning: err ? 'Word-документ создан, PDF не создан. ' + err : '', missing: p.missing });
  });
}

// Одна претензия (прямой вызов из интерфейса)
async function generateClaimFiles(id) {
  let res = null, error = null;
  await generateClaims([id], (_i, r, e) => { res = r; error = e; });
  if (error) throw error;
  return res;
}
handle('claims:generate', (id) => generateClaimFiles(id));

// ---------- фоновые очереди: формирование Word/PDF и отправка в Outlook ----------
const jobs = {
  gen: { total: 0, done: 0, failed: 0, paused: false, running: false, current: null, queue: [], working: new Set(), errors: [] },
  send: { total: 0, done: 0, failed: 0, queued: 0, pauseSec: 5, running: false, current: null, inflight: new Set(), queue: [], errors: [], noticeSeq: 0 },
};
function jobsView() {
  const v = (j) => ({ total: j.total, done: j.done, failed: j.failed, queued: j.queued || 0, paused: !!j.paused, running: j.running, pending: j.queue.length + (j.working ? j.working.size : 0), errors: j.errors.slice(-30) });
  return { gen: v(jobs.gen), send: { ...v(jobs.send), sentTotal: db ? db.sentCount() : 0, noticeSeq: jobs.send.noticeSeq } };
}
function emitJobs() { if (win && !win.isDestroyed()) win.webContents.send('jobs:progress', jobsView()); }
const claimLabel = (id) => { const c = db.getClaim(id); return c ? `${c.consumer_name} (№ ${c.claim_ref || id})` : `претензия ${id}`; };
const firstLine = (e) => String((e && e.message) || e).trim().split('\n')[0];

function enqueueGenerate(ids) {
  const g = jobs.gen;
  if (!g.running && !g.queue.length) Object.assign(g, { total: 0, done: 0, failed: 0, errors: [], paused: false });
  let added = 0;
  for (const id of [...new Set(ids.map(Number))]) if (id !== g.current && !g.queue.includes(id) && !g.working.has(id)) { g.queue.push(id); g.total++; added++; }
  emitJobs();
  runGenerate().catch((e) => { g.errors.push('Сбой очереди формирования: ' + firstLine(e)); console.error(e); emitJobs(); });
  return { added };
}
async function runGenerate() {
  const g = jobs.gen;
  if (g.running) return;
  g.running = true; emitJobs();
  try {
    while (g.queue.length && !g.paused) {
      const chunk = g.queue.splice(0, GEN_CHUNK);
      chunk.forEach((id) => g.working.add(id)); g.current = chunk[0]; emitJobs();
      try {
        await generateClaims(chunk, (id, r, e) => {
          g.working.delete(id);
          if (e) { g.failed++; g.errors.push(`${claimLabel(id)}: ${firstLine(e)}`); }
          else if (r.warning) { g.failed++; g.errors.push(`${claimLabel(id)}: ${r.warning}`); }
          else g.done++;
          g.current = [...g.working][0] || null; emitJobs();
        });
      } catch (e) {
        for (const id of [...g.working]) { g.failed++; g.errors.push(`${claimLabel(id)}: ${firstLine(e)}`); }
      }
      g.working.clear(); g.current = null; emitJobs();
    }
  } finally { g.running = false; g.current = null; emitJobs(); }
}

function claimDocsReady(c) {
  return !!(c && c.document_docx && c.document_pdf && fs.existsSync(c.document_docx) && fs.existsSync(c.document_pdf));
}

// Подготовка одного письма (проверки и тексты). Сама отправка идёт пачкой в одной сессии Outlook.
function prepareSend(id) {
  const c = db.getClaim(id);
  if (!c) throw new Error('претензия не найдена');
  if (c.status === 'sent') throw new Error('уже отправлена');
  if (c.status !== 'approved') throw new Error('сначала откройте предпросмотр и подтвердите претензию');
  const emails = String(c.consumer_email || '').split(/[;,\s]+/).filter(Boolean);
  if (!emails.length || emails.some((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) throw new Error('Email потребителя отсутствует или некорректен');
  if (!claimDocsReady(c)) throw new Error('Word/PDF ещё не сформированы');
  // Защита от повторной отправки — ДО Outlook: иначе письмо уйдёт, а программа покажет ошибку
  db.assertNotSent(id, emails.join('; '));
  return {
    id, recipient: emails.join('; '),
    to: emails.join(';'),
    subject: `Претензия ${c.claim_ref || id} — ${c.supplier_name}`,
    body: renderMailBody(c.supplier_mail_body, c),
    attachments: [c.document_pdf],
    account: String(c.supplier_outlook_account || '').trim(),
    mode: c.supplier_outlook_mode || 'auto',
  };
}

// Запуск PowerShell с построчной обработкой вывода (для прогресса пачки писем)
function psStream(script, args, onLine, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], { windowsHide: true });
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');   // см. ps(): кириллица на границе чанков
    let buf = '', err = '', timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; try { p.kill(); } catch { /* уже завершён */ } }, timeoutMs) : null;
    const flush = (all) => {
      const parts = buf.split(/\r?\n/); buf = all ? '' : parts.pop();
      for (const line of parts) if (line.trim()) { try { onLine(line.trim()); } catch (e) { console.error(e); } }
    };
    p.stdout.on('data', (d) => { buf += d; flush(false); });
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      flush(true);
      if (timedOut) return reject(new Error(`Outlook не ответил за ${Math.round(timeoutMs / 1000)} с`));
      code === 0 ? resolve() : reject(new Error(err.trim() || `PowerShell завершился с кодом ${code}`));
    });
  });
}

function enqueueSend(ids, opts = {}) {
  const s = jobs.send;
  if (!s.running && !s.queue.length) Object.assign(s, { total: 0, done: 0, failed: 0, queued: 0, errors: [] });
  if (Number.isFinite(Number(opts.pauseSec))) s.pauseSec = Math.max(0, Math.min(300, Number(opts.pauseSec)));
  let added = 0;
  for (const id of [...new Set(ids.map(Number))]) if (!s.inflight.has(id) && !s.queue.includes(id)) { s.queue.push(id); s.total++; added++; }
  emitJobs();
  runSend().catch((e) => { s.errors.push('Сбой очереди отправки: ' + firstLine(e)); console.error(e); emitJobs(); });
  return { added };
}

// Отправка пачкой: ВСЕ письма очереди уходят в одной сессии Outlook, затем скрипт ждёт, пока они покинут «Исходящие».
// (Раньше каждое письмо шло отдельным запуском Outlook — после первого остальные оставались в «Исходящих».)
async function runSend() {
  const s = jobs.send;
  if (s.running) return;
  s.running = true; emitJobs();
  try {
    while (s.queue.length) {
      const ids = s.queue.splice(0, s.queue.length);
      s.inflight = new Set(ids);
      const batch = new Map();
      for (const id of ids) {
        try { batch.set(id, prepareSend(id)); } catch (e) { s.failed++; s.errors.push(`${claimLabel(id)}: ${firstLine(e)}`); }
      }
      emitJobs();
      if (!batch.size) { s.inflight = new Set(); continue; }
      const settled = new Set();
      const fail = (id, msg) => { if (settled.has(id)) return; settled.add(id); s.failed++; s.errors.push(`${claimLabel(id)}: ${msg}`); };
      const jobFile = path.join(os.tmpdir(), `uc-mail-${process.pid}-${Date.now()}.json`);
      const logFile = sendLogPath();
      fs.writeFileSync(jobFile, JSON.stringify({ messages: [...batch.values()], pauseSec: s.pauseSec, logFile }), 'utf8');
      try {
        await psStream(scriptPath('outlook-send.ps1'), [jobFile], (line) => {
          const parts = line.split('|');
          const tag = parts[0], id = Number(parts[1]);
          const rest = parts.slice(2).join('|');
          const known = batch.has(id);
          if (tag === 'SENT' && known) {
            if (settled.has(id)) { db.markSendSent(id); if (s.queued > 0) s.queued--; }   // застрявшее письмо всё-таки ушло
            else {
              try { db.recordSend(id, batch.get(id).recipient, '', 'sent', '', batch.get(id).account, { dispatched: true, sentAt: parts[3] || '' }); settled.add(id); s.done++; }
              catch (e) { fail(id, firstLine(e)); }
            }
          } else if (tag === 'QUEUED' && known && !settled.has(id)) {
            try { db.recordSend(id, batch.get(id).recipient, '', 'queued', 'Письмо в «Исходящих» Outlook, ещё не ушло', batch.get(id).account, { dispatched: true, sentAt: parts[3] || '' }); settled.add(id); s.queued++; }
            catch (e) { fail(id, firstLine(e)); }
          } else if (tag === 'STUCK' && known) {
            db.markSendQueued(id, 'Письмо осталось в «Исходящих» Outlook и не ушло. Подробности — в журнале отправки (вкладка Outlook)');
            s.errors.push(`${claimLabel(id)}: письмо осталось в «Исходящих» Outlook и не ушло — смотрите журнал отправки`);
          } else if (tag === 'SKIPPED' && known) fail(id, rest);
          else if (tag === 'ERROR') {
            if (parts[1] === '*') for (const k of batch.keys()) fail(k, rest);
            else if (known) fail(id, rest);
          } else if (tag === 'WARN') s.errors.push('Предупреждение: ' + parts.slice(1).join('|'));
          emitJobs();
        });
      } catch (e) { for (const k of batch.keys()) fail(k, firstLine(e)); }
      finally { try { fs.unlinkSync(jobFile); } catch { /* временный файл */ } }
      for (const k of batch.keys()) fail(k, 'нет ответа от Outlook');
      s.inflight = new Set();
      emitJobs();
    }
  } finally { s.running = false; s.inflight = new Set(); emitJobs(); scheduleMailCheck(); }
}
handle('jobs:state', () => jobsView());
handle('jobs:generate', (ids) => enqueueGenerate(ids || []));
handle('jobs:gen-pause', () => { jobs.gen.paused = true; emitJobs(); return true; });
handle('jobs:gen-resume', () => { jobs.gen.paused = false; emitJobs(); runGenerate().catch((e) => { jobs.gen.errors.push('Сбой очереди формирования: ' + firstLine(e)); emitJobs(); }); return true; });
handle('jobs:gen-cancel', () => { const g = jobs.gen; g.queue = []; g.paused = false; g.total = g.done + g.failed + g.working.size; emitJobs(); return true; });
handle('jobs:send', (ids, opts) => enqueueSend(ids || [], opts || {}));
// Журнал отправки: по нему видно, почему письма остались в «Исходящих»
function sendLogPath() {
  const dir = path.join(dataDir, 'logs'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'outlook-send.log');
  try { if (fs.existsSync(f) && fs.statSync(f).size > 1024 * 1024) fs.renameSync(f, f + '.old'); } catch { /* журнал не критичен */ }
  return f;
}
handle('mail:log', async () => { const f = sendLogPath(); if (!fs.existsSync(f)) fs.writeFileSync(f, 'Журнал отправки пока пуст.\n', 'utf8'); const e = await shell.openPath(f); if (e) throw new Error(e); return f; });

// Предпросмотр внутри приложения: документ собирается из бланка и показывается как HTML, Word не нужен
handle('claims:preview-html', (id) => {
  const { claim, template, buffer, missing } = buildClaimDocx(id);
  const xml = new PizZip(buffer).file('word/document.xml').asText();
  db.markPreviewed(id);
  return { html: docxToHtml(xml), template: template.name, missing, claim: db.getClaim(id) };
});
handle('claims:open-word', async (id) => {
  const c = db.getClaim(id);
  if (!c) throw new Error('Претензия не найдена');
  let file = c.document_docx;
  if (!file || !fs.existsSync(file)) {
    const { claim, buffer } = buildClaimDocx(id);
    const dir = path.join(dataDir, 'claims', String(id)); fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, `${safeName(claim.consumer_name)}-${id}.docx`); fs.writeFileSync(file, buffer);
    db.setClaimFiles(id, file, '');
  }
  const err = await shell.openPath(file);
  if (err) throw new Error(err);
  return true;
});
// Подтверждение к отправке сразу запускает формирование Word/PDF (в фоне, с индикатором прогресса)
handle('claims:approve', (id) => { db.approveClaim(id); enqueueGenerate([id]); return true; });
// Массовое подтверждение: подтверждённые претензии сразу идут в очередь формирования Word/PDF
handle('claims:approve-bulk', (ids) => { const r = db.approveClaimsBulk(ids || []); if (r.approved.length) enqueueGenerate(r.approved); return r; });
// Открывать можно только файлы из папки данных программы: иначе скомпрометированный интерфейс запустил бы любой .exe
function insideDataDir(file) {
  const rel = path.relative(path.resolve(dataDir), path.resolve(String(file || '')));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
handle('claims:open-file', async (file) => {
  if (!insideDataDir(file)) throw new Error('Можно открывать только файлы из папки данных программы');
  const e = await shell.openPath(file); if (e) throw new Error(e); return true;
});

// Отправка одной претензии идёт через ту же фоновую очередь, что и массовая
handle('claims:send', (id) => enqueueSend([id]));
// Пользователь сам отправил письмо (резервный путь) и отмечает претензию отправленной
handle('claims:mark-sent-manual', (id) => { const c = db.getClaim(id); if (!c) throw new Error('Претензия не найдена'); return db.recordSend(id, String(c.consumer_email || ''), '', 'sent', 'вручную'); });
handle('suppliers:delete-many', async (v) => { await makeBackup('before-delete'); return db.deleteSuppliers(v.ids, v); });
handle('mail:sends', () => db.listSends());
// Проверка уведомлений: отчёты о недоставке возвращают претензию в «Подтверждена» (можно отправить повторно), подтверждения доставки отмечаются.
// Запускается вручную (кнопка), автоматически раз в несколько минут, пока есть неподтверждённые письма, и через минуту после рассылки.
const CLAIM_REF_RE = /Претензия\s+(\S+)\s+—/;
let mailCheckRunning = false, mailCheckTimer = null;
async function runMailCheck({ auto = false } = {}) {
  if (mailCheckRunning) return { message: 'Проверка уже выполняется.', applied: 0 };
  mailCheckRunning = true;
  try {
    const since = db.noticeSince();
    if (auto && !since) return { message: '', applied: 0 };
    const notices = [];
    let stat = '', skipped = false;
    const args = since ? ['-Since', since] : [];
    const extra = db.listSuppliers('').map((x) => String(x.outlook_account || '').trim()).filter(Boolean);
    if (extra.length) args.push('-Extra', [...new Set(extra)].join(';'));
    if (auto) args.push('-OnlyIfRunning');   // автопроверка не запускает Outlook сама
    await psStream(scriptPath('outlook-check.ps1'), args, (line) => {
      const p = line.split('|');
      if (p[0] === 'NOTICE') notices.push({ kind: p[1], receivedAt: p[2], topic: p[3], subject: p[4], details: p.slice(5).join('|') });
      else if (p[0] === 'STAT') { stat = `Просмотрено писем: ${p[2]} (ящиков: ${p[1]}).`; if (p[3] === 'skipped') skipped = true; }
    }, 300000);
    if (auto && skipped) return { message: '', applied: 0 };
    let bounced = 0, delivered = 0, delayed = 0, unknown = 0;
    const lost = [];
    for (const n of notices) {
      // Номер претензии ищем в теме письма; у отчётов внешних серверов темы нет — тогда в тексте отчёта (там цитируется исходное письмо)
      const m = CLAIM_REF_RE.exec(n.topic) || CLAIM_REF_RE.exec(n.subject) || CLAIM_REF_RE.exec(n.details);
      const r = db.applyDeliveryNotice({ claimRef: m && m[1], kind: n.kind, subject: n.subject, receivedAt: n.receivedAt, details: n.details });
      if (r === 'unknown') { unknown++; continue; }
      if (r !== 'applied') continue;
      if (n.kind === 'bounced') { bounced++; lost.push(n.topic || n.subject); } else if (n.kind === 'delivered') delivered++; else delayed++;
    }
    const applied = bounced + delivered + delayed;
    if (applied) jobs.send.noticeSeq++;
    const parts = [stat, `Найдено уведомлений: ${notices.length}.`];
    if (bounced) parts.push(`Не доставлено: ${bounced} — претензии снова доступны для отправки (${lost.slice(0, 5).join('; ')}${lost.length > 5 ? '…' : ''}).`);
    if (delivered) parts.push(`Подтверждена доставка: ${delivered}.`);
    if (delayed) parts.push(`Задержка доставки: ${delayed}.`);
    if (unknown) parts.push(`Не связано с претензиями программы: ${unknown}.`);
    if (!notices.length) parts.push('Новых уведомлений нет.');
    emitJobs();
    return { message: parts.filter(Boolean).join(' '), applied };
  } finally { mailCheckRunning = false; }
}
handle('mail:check', () => runMailCheck());
function scheduleMailCheck() {
  clearTimeout(mailCheckTimer);
  mailCheckTimer = setTimeout(() => { if (!jobs.send.running) runMailCheck({ auto: true }).catch((e) => console.error('mail check', e)); }, 60 * 1000);
}

// Диагностика почты отправки: учётная запись или дополнительный ящик
handle('mail:check-sender', async ({ address, mode }) => {
  const accounts = []; let result = null;
  await psStream(scriptPath('outlook-sender-check.ps1'), ['-Address', String(address || ''), '-Mode', String(mode || 'auto')], (line) => {
    const p = line.split('|');
    if (p[0] === 'ACCOUNT') accounts.push(p[1]);
    else if (p[0] === 'RESULT') result = { kind: p[1], text: p.slice(2).join('|') };
  }, 90000);
  return { accounts, ...(result || { kind: 'none', text: 'Outlook не ответил.' }) };
});

// ---------- бланки ----------
handle('templates:list', () => db.listTemplates().map((t) => ({ ...t, exists: fs.existsSync(t.file_path) })));
handle('templates:add', async (opts = {}) => {
  const supplier = opts.supplierId ? db.getSupplier(opts.supplierId) : null;
  if (opts.supplierId && !supplier) throw new Error('Поставщик не найден');
  const picked = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Бланк Word', extensions: ['docx', 'doc'] }] });
  if (picked.canceled || !picked.filePaths[0]) return null;
  const src = picked.filePaths[0];
  const dir = path.join(dataDir, 'templates'); fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(src, path.extname(src));
  let target = path.join(dir, base + '.docx');
  for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i}).docx`);
  if (path.extname(src).toLowerCase() === '.doc') {
    try { await ps(scriptPath('word-convert.ps1'), [src, target]); }
    catch (e) { throw new Error('Формат .doc конвертируется через Microsoft Word, но конвертация не удалась: ' + e.message + '. Сохраните бланк в Word как .docx и добавьте его снова.'); }
  } else fs.copyFileSync(src, target);
  const id = db.addTemplate(supplier ? `${supplier.name} — бланк` : base, target);
  if (supplier) dropOrphan(db.setSupplierTemplate(supplier.id, id));
  return { id, check: inspectDocx(fs.readFileSync(target), PizZip) };
});
function dropOrphan(t) {
  if (!t) return;
  db.deleteTemplate(t.id);
  if (t.file_path.startsWith(path.join(dataDir, 'templates')) && fs.existsSync(t.file_path)) fs.unlinkSync(t.file_path);
}
handle('suppliers:set-template', (v) => { dropOrphan(db.setSupplierTemplate(v.supplierId, v.templateId || null)); return true; });
handle('templates:inspect', (id) => { const t = db.getTemplate(id); if (!t) throw new Error('Бланк не найден'); return inspectDocx(readTemplateBuffer(t), PizZip); });
handle('templates:default', (id) => db.setDefaultTemplate(id));
handle('templates:rename', (v) => db.renameTemplate(v.id, v.name));
handle('templates:delete', (id) => { const t = db.getTemplate(id); db.deleteTemplate(id); if (t && t.file_path.startsWith(path.join(dataDir, 'templates')) && fs.existsSync(t.file_path)) fs.unlinkSync(t.file_path); return true; });
handle('templates:open', async (id) => { const t = db.getTemplate(id); if (!t) throw new Error('Бланк не найден'); const e = await shell.openPath(t.file_path); if (e) throw new Error(e); return true; });
handle('templates:folder', async () => { const dir = path.join(dataDir, 'templates'); fs.mkdirSync(dir, { recursive: true }); await shell.openPath(dir); return dir; });

// ---------- выгрузка и резервные копии ----------
// ---------- аналитика по выгрузкам ----------
// Аналитический центр и сквозные связи (v1.7.0)
handle('ins:meta', () => db.insightsMeta());
handle('ins:overview', (f) => db.insightsOverview(f || {}));
handle('ins:pivot', ({ filter, spec }) => db.insightsPivot(filter || {}, spec || {}));
handle('ins:drill', ({ filter, spec }) => db.insightsDrill(filter || {}, spec || {}));
handle('ins:flow', (f) => db.insightsFlow(f || {}));
handle('ins:forecast', (f) => db.insightsForecast(f || {}, { horizon: Number((f || {}).horizon) || 6 }));
handle('ins:anomalies', (f) => db.insightsAnomalies(f || {}));
handle('ins:actions', (f) => db.insightsActions(f || {}));
handle('ins:scorecard', ({ filter, by }) => db.insightsScorecard(filter || {}, by || 'supplier'));
handle('ins:cohorts', (f) => db.insightsCohorts(f || {}));
handle('link:search', (q) => db.globalSearch(q));
handle('link:consumer', (id) => db.consumer360(Number(id)));
handle('link:supplier', (id) => db.supplier360(Number(id)));
handle('an:batches', () => db.analyticsBatches());
handle('an:compare', (f) => db.analyticsCompare(f || {}));
handle('an:trend', (f) => db.analyticsTrend(f || {}));
handle('an:effect', (f) => db.analyticsEffect(f || {}));
// Выгрузка любой таблицы аналитики (с текущими фильтрами и сортировкой) в Excel
handle('export:table', async ({ title, header, rows }) => {
  const XLSX = require('xlsx');
  const safe = String(title || 'Аналитика').replace(/[\\/:*?"<>|[\]]+/g, ' ').trim();
  const picked = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), `${safe}-${new Date().toISOString().slice(0, 10)}.xlsx`), filters: [{ name: 'Excel', extensions: ['xlsx'] }] });
  if (picked.canceled || !picked.filePath) return null;
  const ws = XLSX.utils.aoa_to_sheet([header].concat(rows));
  ws['!cols'] = header.map((h, i) => ({ wch: Math.min(48, Math.max(10, String(h).length + 2, ...rows.slice(0, 200).map((r) => String(r[i] === null || r[i] === undefined ? '' : r[i]).length + 2))) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, safe.slice(0, 31) || 'Аналитика');
  XLSX.writeFile(wb, picked.filePath);
  shell.showItemInFolder(picked.filePath);
  return picked.filePath;
});
handle('export:excel', async (kind) => {
  const XLSX = require('xlsx');
  let aoa, name;
  if (kind === 'claims') {
    name = 'Претензии';
    aoa = [['№', 'Потребитель', 'Поставщик', 'Договор', 'КП', 'Адрес', 'Долг', 'Пени', 'Итого', 'Статус', 'Email']].concat(db.listClaims({}).map((c) => [c.claim_ref, c.consumer_name, c.supplier_name, c.contract_number, c.kp_number, c.premises_address, c.debt, c.penalty, c.total, c.status, c.consumer_email]));
  } else {
    name = 'Задолженность';
    aoa = [['Потребитель', 'Поставщик', 'Договор', 'КП', 'Адрес', 'Долг', 'Пени', 'Email']].concat(db.listAllContracts().map((c) => [c.consumer_name, c.supplier_name, c.contract_number, c.kp_number, c.premises_address, c.debt, c.penalty, c.consumer_email]));
  }
  const picked = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), `${name}-${new Date().toISOString().slice(0, 10)}.xlsx`), filters: [{ name: 'Excel', extensions: ['xlsx'] }] });
  if (picked.canceled || !picked.filePath) return null;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  XLSX.writeFile(wb, picked.filePath);
  shell.showItemInFolder(picked.filePath);
  return picked.filePath;
});
handle('data:restore', async () => {
  const picked = await dialog.showOpenDialog(win, { properties: ['openFile'], defaultPath: path.join(dataDir, 'backups'), filters: [{ name: 'SQLite backup', extensions: ['sqlite', 'db'] }] });
  if (picked.canceled) return null;
  const target = path.join(dataDir, 'restore-preview.sqlite');
  fs.copyFileSync(picked.filePaths[0], target);
  return { file: target, message: 'Резервная копия скопирована для проверки. Для восстановления закройте приложение и замените основной файл базы после создания дополнительной копии.' };
});
handle('data:backups', () => { const dir = path.join(dataDir, 'backups'); return fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.sqlite')).sort().reverse().slice(0, 30) : []; });
handle('data:backup-now', () => makeBackup('manual'));

// ---------- запуск ----------
function seedTemplates() {
  const dir = path.join(dataDir, 'templates');
  fs.mkdirSync(dir, { recursive: true });
  if (db.listTemplates().length) return;
  const bundled = [['claim-kurkino.docx', 'Бланк «Жилищник района Куркино»', true], ['claim-template.docx', 'Универсальный бланк', false]];
  for (const [file, name, def] of bundled) {
    const src = path.join(__dirname, '../../assets', file);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, file);
    if (!fs.existsSync(dst)) fs.copyFileSync(src, dst);
    db.addTemplate(name, dst, def);
  }
}

// Вторая копия программы работала бы с тем же файлом базы и могла бы параллельно отправлять письма
if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    dataDir = path.join(app.getPath('documents'), 'UnifiedClaims');
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      db = new AppDatabase(path.join(dataDir, 'unifiedclaims.sqlite'));
    } catch (e) {
      dialog.showErrorBox('Не удалось открыть базу данных', `${firstLine(e)}\n\nФайл: ${path.join(dataDir, 'unifiedclaims.sqlite')}\nВозможно, база занята другой программой или повреждена. Резервные копии лежат в папке backups рядом с базой.`);
      app.exit(1);
      return;
    }
    try { db.crmUser = os.userInfo().username || ''; } catch { db.crmUser = ''; }
    seedTemplates();
    // Папки с файлами ранее созданных претензий (claims\<id>) не должны пересекаться с новыми номерами,
    // даже если сами записи когда-то были удалены.
    try {
      const cd = path.join(dataDir, 'claims');
      if (fs.existsSync(cd)) db.raiseClaimSeq(Math.max(0, ...fs.readdirSync(cd).filter((x) => /^\d+$/.test(x)).map(Number)));
    } catch (e) { console.error('claim seq', e); }
    db.crmSyncSafe();                    // CRM: для базы версии 1.5.x открывает дела по текущим должникам
    db.crmTick({ force: true });
    makeBackup();
    setInterval(makeBackup, 6 * 60 * 60 * 1000);   // раз в 6 часов: имя копии зависит от даты, новая копия появится после полуночи
    setInterval(() => { if (!jobs.send.running) runMailCheck({ auto: true }).catch((e) => console.error('mail check', e)); }, 5 * 60 * 1000);
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  }).catch((e) => { dialog.showErrorBox('Ошибка запуска', firstLine(e)); app.exit(1); });
}
// Закрытие во время отправки: база закроется, и письма, уже ушедшие в Outlook, не будут записаны — претензию потом можно отправить повторно
let quitConfirmed = false;
app.on('before-quit', (e) => {
  if (!quitConfirmed && db && (jobs.send.running || jobs.gen.running)) {
    const busy = jobs.send.running ? 'идёт отправка писем в Outlook' : 'идёт формирование Word/PDF';
    const r = dialog.showMessageBoxSync({ type: 'warning', buttons: ['Подождать', 'Закрыть всё равно'], defaultId: 0, cancelId: 0, title: 'Работа ещё не завершена', message: `Сейчас ${busy}.`, detail: 'Если закрыть программу сейчас, уже отправленные письма не будут отмечены в базе, и по ним возможна повторная отправка.' });
    if (r === 0) { e.preventDefault(); return; }
    quitConfirmed = true;
  }
  if (db) { try { db.close(); } catch { /* уже закрыта */ } db = null; }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
