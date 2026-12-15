'use strict';
require('./helpers/sqlite-shim');
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/core/crm');
const { AppDatabase } = require('../src/db/appDatabase');
const { buildPlan } = require('../src/core/importer');
const rows = require('./fixtures/kurkino-sheet1.json');

const DAY = 86400000;
const later = (days) => new Date(Date.now() + days * DAY);

function setup() {
  const db = new AppDatabase(':memory:');
  db.crmUser = 'tester';
  db.applyPlan(buildPlan([{ name: 'Sheet1', rows }], { defaultSupplier: 'ГБУ «Жилищник района Куркино»' }), 'f.xlsx');
  return db;
}
const debtors = (db) => db.listAllContracts().filter((c) => c.debt + c.penalty > 0);
function sendClaim(db, contractId) {
  const id = db.createClaimsBulk([contractId]).created[0];
  db.markPreviewed(id); db.approveClaim(id);
  db.recordSend(id, 'x@y.ru', '', 'sent', '', 'o@g.ru', { dispatched: true });
  return id;
}
// самый крупный должник: из его договора безопасно вычитать оплаты в тестах
const biggest = (db) => debtors(db).sort((a, b) => b.debt + b.penalty - (a.debt + a.penalty))[0];
const caseOf = (db, consumerId) => db.db.prepare('SELECT * FROM crm_cases WHERE consumer_id=? AND closed_at IS NULL').get(consumerId);

// ---------------- ядро ----------------
test('даты: конец месяца не «перепрыгивает», разбор форматов', () => {
  assert.equal(C.addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(C.addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(C.addMonths('2026-11-15', 3), '2027-02-15');
  assert.equal(C.isoDay(C.parseDate('01.09.2026')), '2026-09-01');
  assert.equal(C.daysBetween('2026-09-01', '2026-10-01'), 30);
  assert.equal(C.parseDate('мусор'), null);
});

test('рассрочка: сумма сходится до копейки, остаток в последнем платеже, проверки входа', () => {
  const s = C.buildSchedule({ total: 1000, count: 3, firstDate: '2026-12-10' });
  assert.deepEqual(s.map((x) => x.amount), [333.33, 333.33, 333.34]);
  assert.deepEqual(s.map((x) => x.dueDate), ['2026-12-10', '2027-01-10', '2027-02-10']);
  assert.equal(Math.round(s.reduce((a, x) => a + x.amount, 0) * 100) / 100, 1000);
  assert.deepEqual(C.buildSchedule({ total: 90, count: 3, firstDate: '2026-12-01', monthly: false, stepDays: 14 }).map((x) => x.dueDate), ['2026-12-01', '2026-12-15', '2026-12-29']);
  assert.throws(() => C.buildSchedule({ total: 0, count: 2, firstDate: '2026-12-01' }), /больше нуля/);
  assert.throws(() => C.buildSchedule({ total: 10, count: 99, firstDate: '2026-12-01' }), /от 1 до 36/);
  assert.throws(() => C.buildSchedule({ total: 10, count: 2, firstDate: '' }), /дату/);
});

test('исковая давность: ok / warn / expired по самому раннему периоду', () => {
  const now = new Date(2026, 11, 6);
  assert.equal(C.limitationInfo('2026-09-01', now).status, 'ok');
  assert.equal(C.limitationInfo('2023-12-01', now).status, 'warn');     // истекает в начале 2027
  assert.equal(C.limitationInfo('2022-01-01', now).status, 'expired');
  assert.equal(C.limitationInfo('', now).status, 'unknown');
  assert.equal(C.oldestPeriod(['01.09.2026', '01.03.2026', 'мусор']), '2026-03-01');
});

test('скоринг: прозрачные факторы, рассрочка снижает, нарушенные обещания и истёкшая претензия повышают', () => {
  const now = new Date(2026, 11, 6);
  const base = { total: 30000, oldestPeriod: '2026-03-01', stage: 'reminder', lastActivityAt: '2026-12-01', hasEmail: true, hasPhone: true };
  const a = C.scoreCase(base, now);
  assert.ok(a.score > 0 && a.factors.length >= 2);
  assert.ok(C.scoreCase({ ...base, planStatus: 'active' }, now).score < a.score);
  assert.ok(C.scoreCase({ ...base, brokenPromises: 2 }, now).score > a.score);
  const expired = C.scoreCase({ ...base, stage: 'claim_sent', claimSentAt: '2026-10-01 10:00:00' }, now);
  assert.ok(expired.factors.some((f) => /Срок по претензии/.test(f.label)));
  const big = C.scoreCase({ total: 250000, oldestPeriod: '2025-01-01', stage: 'claim_sent', claimSentAt: '2026-09-01 10:00:00', brokenPromises: 1, lastActivityAt: '2026-10-01', hasEmail: true }, now);
  assert.equal(big.level, 'high');
  assert.ok(big.score <= 100);
  assert.equal(C.scoreCase({ total: 0 }, now).score, 0);
});

test('готовность к передаче юристам и рекомендации', () => {
  const now = new Date(2026, 11, 6);
  const ctx = { total: 50000, oldestPeriod: '2026-01-01', claimSentAt: '2026-10-01 09:00:00', claimDelivered: false, hasEmail: true };
  const r = C.legalReadiness(ctx, now);
  assert.equal(r.ready, true);
  assert.equal(r.items.find((i) => i.key === 'delivery').ok, false);   // предупреждение, но не блокировка
  assert.equal(C.legalReadiness({ ...ctx, claimSentAt: '' }, now).ready, false);
  assert.equal(C.legalReadiness({ ...ctx, claimSentAt: '2026-12-01 09:00:00' }, now).ready, false);   // срок не истёк
  assert.equal(C.legalReadiness({ ...ctx, planStatus: 'active' }, now).ready, false);
  assert.equal(C.suggestNextAction({ stage: 'identified', hasEmail: false, hasPhone: false }, now).kind, 'contacts');
  assert.equal(C.suggestNextAction({ stage: 'claim_sent', hasEmail: true, claimExpired: true }, now).kind, 'decision');
  assert.equal(C.suggestNextAction({ stage: 'reminder', hasEmail: true }, now).kind, 'claim');
  assert.equal(C.suggestNextAction({ stage: 'negotiation', hasEmail: true, planOverdue: true }, now).kind, 'call');
});

test('тексты обращений: сумма и организация подставляются, неизвестный вид — ошибка', () => {
  const ctx = { name: 'Иванов И. И.', total: 12345.6, debt: 10000, penalty: 2345.6, supplier: 'ГБУ «Жилищник»', contract: '77-12', payBy: '2026-12-20' };
  for (const k of Object.keys(C.MESSAGE_KINDS)) {
    const t = C.renderMessage(k, ctx);
    assert.match(t, /12\s?345,60/);
    assert.ok(!/undefined|NaN/.test(t));
  }
  assert.match(C.renderMessage('sms', ctx), /20\.12\.2026/);
  assert.throws(() => C.renderMessage('fax', ctx));
});

// ---------------- слой данных ----------------
test('импорт автоматически открывает по одному делу на должника; повторная синхронизация идемпотентна', () => {
  const db = setup();
  const n = new Set(debtors(db).map((c) => c.consumer_id)).size;
  const list = db.crmListCases();
  assert.equal(list.length, n);
  assert.ok(list.every((c) => c.stage === 'identified' && c.total > 0 && c.score >= 0));
  assert.deepEqual(db.crmSync(), { opened: 0, closed: 0, payments: 0, collected: 0 });
  assert.equal(db.crmListCases().length, n);
  // отсортировано по приоритету
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].score >= list[i].score);
});

test('отправка претензии двигает дело в «Претензия направлена» и создаёт одну задачу на +30 дней', () => {
  const db = setup();
  const ct = debtors(db)[0];
  const claimId = sendClaim(db, ct.id);
  const cs = caseOf(db, ct.consumer_id);
  assert.equal(cs.stage, 'claim_sent');
  const tasks = db.db.prepare("SELECT * FROM crm_tasks WHERE case_id=?").all(cs.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, 'check_payment');
  assert.equal(tasks[0].due_date, C.addDays(C.isoDay(new Date()), 30));
  db.crmOnClaimSent(claimId);                       // повторный хук не плодит задачи
  assert.equal(db.db.prepare('SELECT count(*) n FROM crm_tasks WHERE case_id=?').get(cs.id).n, 1);
  const full = db.crmGetCase(cs.id);
  assert.equal(full.claims.length, 1);
  assert.ok(full.timeline.some((t) => t.kind === 'claim'));
  assert.ok(full.timeline.some((t) => t.kind === 'stage'));
});

test('дело открывается сразу в «Претензия направлена», если претензия отправлялась до включения CRM', () => {
  const db = setup();
  const ct = debtors(db)[0];
  sendClaim(db, ct.id);
  db.db.prepare('DELETE FROM crm_cases').run();    // как база версии 1.5.x до обновления
  db.crmSync();
  assert.equal(caseOf(db, ct.consumer_id).stage, 'claim_sent');
});

test('срок претензии истёк: тик создаёт ровно одну задачу «решение», юристам — только через проверку готовности', () => {
  const db = setup();
  const ct = debtors(db)[0];
  sendClaim(db, ct.id);
  const cs = caseOf(db, ct.consumer_id);
  const future = later(31);
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).claim_expired, false);
  db.crmTick({ now: future, force: true });
  db.crmTick({ now: future, force: true });
  const dec = db.db.prepare("SELECT * FROM crm_tasks WHERE case_id=? AND kind='decision'").all(cs.id);
  assert.equal(dec.length, 1);
  // сейчас (срок не истёк) — передача блокируется
  assert.throws(() => db.crmSetStage(cs.id, 'legal'), (e) => e.code === 'NOT_READY' && /Срок ожидания/.test(e.message));
  // через 31 день — разрешена и создаёт задачу подготовки пакета
  assert.equal(db.crmSetStage(cs.id, 'legal', { now: future }), true);
  assert.equal(caseOf(db, ct.consumer_id).stage, 'legal');
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE case_id=? AND kind='legal'").get(cs.id).n, 1);
  // принудительная передача без претензии допускается (юрист принял решение)
  const other = debtors(db).find((c) => c.consumer_id !== ct.consumer_id);
  const cs2 = caseOf(db, other.consumer_id);
  assert.throws(() => db.crmSetStage(cs2.id, 'legal'), /не готово/);
  assert.equal(db.crmSetStage(cs2.id, 'legal', { force: true }), true);
});

test('оплата: снижение долга фиксируется, полное погашение закрывает дело и отменяет задачи; новая задолженность — новое дело', () => {
  const db = setup();
  const ct = biggest(db);
  sendClaim(db, ct.id);
  const cs = caseOf(db, ct.consumer_id);
  const total = ct.debt + ct.penalty;
  // частичная оплата: долг снижается на 1000
  db.db.prepare('UPDATE contracts SET debt=debt-1000 WHERE id=?').run(ct.id);
  let r = db.crmSync();
  assert.equal(r.payments, 1); assert.equal(r.collected, 1000);
  assert.equal(db.db.prepare('SELECT last_total FROM crm_cases WHERE id=?').get(cs.id).last_total, Math.round((total - 1000) * 100) / 100);
  assert.equal(db.crmDashboard().collected.amount, 1000);
  // повторная синхронизация без изменений не дублирует оплату
  assert.equal(db.crmSync().payments, 0);
  // полное погашение
  db.db.prepare('UPDATE contracts SET debt=0,penalty=0 WHERE consumer_id=?').run(ct.consumer_id);
  r = db.crmSync();
  assert.equal(r.closed, 1);
  const closed = db.db.prepare('SELECT * FROM crm_cases WHERE id=?').get(cs.id);
  assert.equal(closed.close_reason, 'paid');
  assert.ok(closed.closed_at);
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE case_id=? AND status='open'").get(cs.id).n, 0);
  // долг появился снова — новое дело, старое остаётся в архиве
  db.db.prepare('UPDATE contracts SET debt=500 WHERE id=?').run(ct.id);
  assert.equal(db.crmSync().opened, 1);
  const fresh = caseOf(db, ct.consumer_id);
  assert.notEqual(fresh.id, cs.id);
  assert.equal(fresh.stage, 'identified');   // старая претензия относилась к закрытому делу
  assert.equal(db.crmListCases({ closed: true }).length, 1);
});

test('обещание оплаты: переводит в «Переговоры», просрочка → «нарушено» + задача, поздняя оплата засчитывается', () => {
  const db = setup();
  const ct = biggest(db);
  const cs = caseOf(db, ct.consumer_id);
  const day = C.addDays(C.isoDay(new Date()), 5);
  const pid = db.crmAddPromise(cs.id, { promised_date: day, amount: 1000, note: 'по телефону' });
  assert.equal(caseOf(db, ct.consumer_id).stage, 'negotiation');
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).pending_promise_date, day);
  db.crmTick({ now: later(6), force: true });
  assert.equal(db.db.prepare('SELECT status FROM crm_promises WHERE id=?').get(pid).status, 'broken');
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE case_id=? AND auto_key=?").get(cs.id, `promise:${pid}`).n, 1);
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).broken_promises, 1);
  // оплата поступила с опозданием — обещание засчитано
  db.db.prepare('UPDATE contracts SET debt=debt-1500 WHERE id=?').run(ct.id);
  db.crmSync();
  assert.equal(db.db.prepare('SELECT status FROM crm_promises WHERE id=?').get(pid).status, 'kept');
  const d = db.crmDashboard();
  assert.equal(d.promises.kept, 1); assert.equal(d.promises.rate, 100);
  assert.throws(() => db.crmAddPromise(cs.id, { promised_date: '' }), /дату/);
});

test('рассрочка: график, распределение оплаты по платежам, просрочка → задача, нарушение по истечении льготного срока', () => {
  const db = setup();
  const ct = biggest(db);
  const cs = caseOf(db, ct.consumer_id);
  const first = C.addDays(C.isoDay(new Date()), 10);
  const planId = db.crmCreatePlan(cs.id, { total: 3000, count: 3, firstDate: first });
  assert.equal(caseOf(db, ct.consumer_id).stage, 'negotiation');
  assert.throws(() => db.crmCreatePlan(cs.id, { total: 100, count: 2, firstDate: first }), /уже действует/);
  assert.equal(db.crmGetCase(cs.id).plans[0].items.length, 3);
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).plan_status, 'active');
  // оплата 1500 закрывает 1-й платёж полностью и половину 2-го
  db.db.prepare('UPDATE contracts SET debt=debt-1500 WHERE id=?').run(ct.id);
  db.crmSync();
  const items = db.db.prepare('SELECT * FROM crm_plan_items WHERE plan_id=? ORDER BY due_date').all(planId);
  assert.deepEqual(items.map((i) => i.status), ['paid', 'pending', 'pending']);
  assert.equal(items[1].paid_amount, 500);
  // 2-й платёж: через 2 дня после срока — просрочен (в пределах льготных 5 дней), через 10 — рассрочка нарушена
  const due2 = items[1].due_date;
  db.crmTick({ now: C.parseDate(C.addDays(due2, 0)), force: true });
  assert.equal(db.db.prepare('SELECT status FROM crm_plan_items WHERE id=?').get(items[1].id).status, 'pending');   // в день срока ещё не просрочен
  db.crmTick({ now: C.parseDate(C.addDays(due2, 2)), force: true });
  assert.equal(db.db.prepare('SELECT status FROM crm_plan_items WHERE id=?').get(items[1].id).status, 'overdue');
  assert.equal(db.db.prepare('SELECT status FROM crm_plans WHERE id=?').get(planId).status, 'active');
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).plan_overdue, true);
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE auto_key=?").get(`plan-item:${items[1].id}`).n, 1);
  db.crmTick({ now: C.parseDate(C.addDays(due2, 10)), force: true });
  assert.equal(db.db.prepare('SELECT status FROM crm_plans WHERE id=?').get(planId).status, 'broken');
  // ручная отметка платежа и отмена
  const id2 = db.crmCreatePlan(cs.id, { total: 200, count: 1, firstDate: first });
  assert.equal(db.crmCancelPlan(id2), true);
  assert.throws(() => db.crmCancelPlan(id2), /не найден/);
});

test('закрытие и повторное открытие дела, обязательные комментарии, назначение ответственного', () => {
  const db = setup();
  const ct = debtors(db)[0];
  const cs = caseOf(db, ct.consumer_id);
  assert.throws(() => db.crmCloseCase(cs.id, 'other', ''), /комментарий/);
  assert.throws(() => db.crmCloseCase(cs.id, 'nope'), /причину/);
  db.crmAssign([cs.id], 'Петрова');
  assert.equal(db.crmListCases({ assignee: 'Петрова' }).length, 1);
  assert.equal(db.crmListCases({ assignee: '__none__' }).length, db.crmListCases().length - 1);
  db.crmAddTask(cs.id, { title: 'Позвонить', due_date: C.isoDay(new Date()) });
  db.crmCloseCase(cs.id, 'court', 'подан судебный приказ');
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE case_id=? AND status='open'").get(cs.id).n, 0);
  assert.throws(() => db.crmAddActivity(cs.id, { kind: 'note', text: 'x' }), /закрыто/);
  assert.equal(db.crmReopenCase(cs.id), cs.id);
  assert.equal(caseOf(db, ct.consumer_id).stage, 'reminder');
  // у потребителя уже есть открытое дело — второе не открывается
  db.crmCloseCase(cs.id, 'paid');
  db.db.prepare('INSERT INTO crm_cases(consumer_id,stage) VALUES(?,?)').run(ct.consumer_id, 'reminder');
  assert.throws(() => db.crmReopenCase(cs.id), /уже есть открытое/);
});

test('взаимодействия: звонок переводит «Выявлена» → «Напоминание», заметка — нет; старые комментарии видны в хронологии', () => {
  const db = setup();
  const [a, b] = [...new Set(debtors(db).map((c) => c.consumer_id))];
  const ca = caseOf(db, a), cb = caseOf(db, b);
  db.crmAddActivity(cb.id, { kind: 'note', text: 'заметка' });
  assert.equal(caseOf(db, b).stage, 'identified');
  db.crmAddActivity(ca.id, { kind: 'call', outcome: 'no_answer', text: 'не взял трубку' });
  assert.equal(caseOf(db, a).stage, 'reminder');
  assert.throws(() => db.crmAddActivity(ca.id, { kind: 'dance', text: 'x' }), /Неизвестный/);
  assert.throws(() => db.crmAddActivity(ca.id, { kind: 'call' }), /Опишите/);
  db.addConsumerComment(a, 'комментарий из карточки потребителя');
  const tl = db.crmTimeline(ca.id);
  assert.ok(tl.some((t) => t.legacy === 1 && /карточки потребителя/.test(t.text)));
  assert.ok(tl.some((t) => t.kind === 'call' && t.author === 'tester'));
});

test('слияние потребителей переносит дела и историю, не нарушая «одно открытое дело на потребителя»', () => {
  const db = setup();
  const ids = [...new Set(debtors(db).map((c) => c.consumer_id))];
  const [keep, drop] = ids;
  const ck = caseOf(db, keep), cd = caseOf(db, drop);
  db.crmAddActivity(cd.id, { kind: 'call', outcome: 'reached', text: 'звонок по дублю' });
  db.mergeConsumers(keep, [drop]);
  assert.equal(db.db.prepare('SELECT count(*) n FROM crm_cases WHERE consumer_id=? AND closed_at IS NULL').get(keep).n, 1);
  assert.equal(db.db.prepare('SELECT count(*) n FROM crm_cases WHERE id=?').get(cd.id).n, 0);
  assert.ok(db.crmTimeline(ck.id).some((t) => /звонок по дублю/.test(t.text)));
  // у дубля было дело, а у основной карточки — нет: дело переходит
  const db2 = setup();
  const [k2, d2] = [...new Set(debtors(db2).map((c) => c.consumer_id))];
  db2.db.prepare('DELETE FROM crm_cases WHERE consumer_id=?').run(k2);
  db2.mergeConsumers(k2, [d2]);
  assert.equal(caseOf(db2, k2).consumer_id, k2);
});

test('удаление потребителя удаляет его дела (каскад)', () => {
  const db = setup();
  const ct = debtors(db)[0];
  const cs = caseOf(db, ct.consumer_id);
  db.crmAddActivity(cs.id, { kind: 'note', text: 'x' });
  db.deleteConsumers([ct.consumer_id], { force: true });
  assert.equal(db.db.prepare('SELECT count(*) n FROM crm_cases WHERE id=?').get(cs.id).n, 0);
  assert.equal(db.db.prepare('SELECT count(*) n FROM crm_activities WHERE case_id=?').get(cs.id).n, 0);
});

test('очередь «Моя работа» и дашборд: разделы, суммы и фильтры согласованы', () => {
  const db = setup();
  const list = db.crmListCases();
  const cs = list[0];
  db.crmAssign([cs.id], 'Иванова');
  db.crmAddTask(cs.id, { title: 'Просроченная', due_date: C.addDays(C.isoDay(new Date()), -2), kind: 'call' });
  db.crmAddTask(cs.id, { title: 'Сегодня', due_date: C.isoDay(new Date()) });
  db.crmAddTask(cs.id, { title: 'На неделе', due_date: C.addDays(C.isoDay(new Date()), 3) });
  db.crmAddTask(cs.id, { title: 'Позже', due_date: C.addDays(C.isoDay(new Date()), 40) });
  const q = db.crmQueue({ assignee: 'Иванова' });
  assert.equal(q.overdue.length, 1); assert.equal(q.today.length, 1); assert.equal(q.week.length, 1); assert.equal(q.later, 1);
  assert.equal(q.attention.noNextStep.length, 0);                 // у единственного дела исполнителя есть задачи
  assert.equal(db.crmQueue({ assignee: 'Никто' }).overdue.length, 0);
  assert.ok(db.crmQueue().attention.noNextStep.length === list.length - 1);
  const d = db.crmDashboard();
  assert.equal(d.open, list.length);
  assert.equal(d.byStage.reduce((a, s) => a + s.count, 0), list.length);
  assert.equal(d.aging.reduce((a, s) => a + s.count, 0), list.length);
  assert.equal(Math.round(d.inWork * 100), Math.round(list.reduce((a, c) => a + c.total, 0) * 100));
  assert.equal(d.tasks.overdue, 1);
  assert.ok(d.byAssignee.some((x) => x.assignee === 'Иванова' && x.count === 1));
  assert.equal(db.crmListCases({ flag: 'overdue_tasks' }).length, 1);
  assert.equal(db.crmListCases({ stage: 'legal' }).length, 0);
  assert.equal(db.crmListCases({ search: cs.consumer_name.slice(0, 5) }).some((c) => c.id === cs.id), true);
  assert.equal(db.crmListCases({ minDebt: 1e12 }).length, 0);
  // задачи
  const t = db.db.prepare("SELECT id FROM crm_tasks WHERE title='Сегодня'").get();
  db.crmUpdateTask(t.id, { status: 'done' });
  assert.equal(db.crmQueue({ assignee: 'Иванова' }).today.length, 0);
});

test('тексты для дела и настройки CRM', () => {
  const db = setup();
  const cs = db.crmListCases()[0];
  for (const k of ['sms', 'email', 'call']) assert.ok(db.crmMessage(cs.id, k).length > 40);
  assert.equal(db.crmCfg().claim_days, 30);
  assert.equal(db.crmSetCfg({ claim_days: 45, auto_open: false }).claim_days, 45);
  assert.equal(db.crmCfg().auto_open, false);
  assert.throws(() => db.crmSetCfg({ claim_days: 'abc' }), /число/);
  // auto_open=false: новые должники не получают дел автоматически
  db.db.prepare('DELETE FROM crm_cases').run();
  assert.equal(db.crmSync().opened, 0);
  assert.equal(db.crmSync({ openNew: true }).opened > 0, true);
  // ручное открытие дела
  const free = db.db.prepare("SELECT id FROM consumers WHERE id NOT IN (SELECT consumer_id FROM contracts WHERE debt+penalty>0) LIMIT 1").get();
  if (free) assert.throws(() => db.crmOpenCaseFor(free.id), /нет задолженности/);
});

test('недоставленная претензия: дело возвращается на «Напоминание», срок не идёт, создаётся задача уточнить адрес', () => {
  const db = setup();
  const ct = debtors(db)[0];
  const claimId = sendClaim(db, ct.id);
  const cs = caseOf(db, ct.consumer_id);
  assert.equal(cs.stage, 'claim_sent');
  const ref = db.getClaim(claimId).claim_ref;
  const r = db.applyDeliveryNotice({ claimRef: ref, kind: 'bounced', subject: 'Недоставлено', receivedAt: '2999-01-01 10:00:00', details: 'ящик не существует' });
  assert.equal(r, 'applied');
  assert.equal(caseOf(db, ct.consumer_id).stage, 'reminder');
  assert.equal(db.db.prepare("SELECT count(*) n FROM crm_tasks WHERE case_id=? AND auto_key=?").get(cs.id, `bounce:${claimId}`).n, 1);
  assert.equal(db.db.prepare("SELECT status FROM crm_tasks WHERE case_id=? AND auto_key=?").get(cs.id, `claim:${claimId}`).status, 'cancelled');
  assert.equal(db.crmListCases().find((c) => c.id === cs.id).claim_sent_at, '');     // недоставленная претензия срок не запускает
  assert.deepEqual(Object.keys(db.crmBadge()), ['overdue', 'today']);
});

test('целостность IPC: каждый CRM-канал из preload имеет обработчик в main, а каждый вызов uc.crm* из интерфейса есть в preload', () => {
  const fs = require('node:fs'), path = require('node:path');
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const preload = read('src/main/preload.js'), main = read('src/main/main.js'), ui = read('src/renderer/crm.js');
  const channels = [...preload.matchAll(/(crm\w*): c\('([^']+)'\)/g)];
  assert.ok(channels.length >= 25);
  for (const [, , ch] of channels) assert.ok(main.includes(`handle('${ch}'`), `нет обработчика ${ch}`);
  const exposed = new Set(channels.map((m) => m[1]));
  for (const [, name] of ui.matchAll(/uc\.(crm\w+)\(/g)) assert.ok(exposed.has(name), `uc.${name} не объявлен в preload`);
});
