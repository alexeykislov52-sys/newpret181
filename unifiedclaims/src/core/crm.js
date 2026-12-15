'use strict';
// CRM досудебной работы с должниками ЖКУ — чистая бизнес-логика (без БД и Electron, тестируется в Node).
// Юридические параметры (срок претензии, срок давности, пороги) — настройки, а не «зашитые» константы:
// их значения должен утвердить юрист организации (см. docs/CRM_DESIGN.md).

const EPS = 0.005;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// ---------- справочники ----------
/** Стадии досудебной работы (порядок = порядок колонок доски). Закрытое дело стадии не имеет: closed_at + причина. */
const STAGES = [
  { id: 'identified', title: 'Выявлена', hint: 'Долг найден в реестре, работа не начата' },
  { id: 'reminder', title: 'Напоминание', hint: 'Мягкое взыскание: звонок, SMS, письмо' },
  { id: 'claim_sent', title: 'Претензия направлена', hint: 'Ожидание оплаты в установленный срок' },
  { id: 'negotiation', title: 'Переговоры / рассрочка', hint: 'Есть обещание оплаты или график платежей' },
  { id: 'legal', title: 'Юристам', hint: 'Подготовка судебного приказа / иска' },
];
const STAGE_IDS = STAGES.map((s) => s.id);
const STAGE_TITLE = Object.fromEntries(STAGES.map((s) => [s.id, s.title]));

const CLOSE_REASONS = {
  paid: 'Долг погашен',
  plan_done: 'Рассрочка исполнена',
  court: 'Передано в суд',
  written_off: 'Списано / взыскание невозможно',
  other: 'Иная причина',
};
const ACTIVITY_KINDS = {
  call: 'Звонок', sms: 'SMS', email: 'Письмо', visit: 'Визит', letter: 'Бумажное письмо', note: 'Заметка',
  stage: 'Смена стадии', claim: 'Претензия', payment: 'Оплата', promise: 'Обещание', plan: 'Рассрочка', task: 'Задача', system: 'Система',
};
const USER_ACTIVITY_KINDS = ['call', 'sms', 'email', 'visit', 'letter', 'note'];
const CALL_OUTCOMES = {
  reached: 'Дозвонились', no_answer: 'Не отвечает', wrong_number: 'Неверный номер', refused: 'Отказ платить',
  promised: 'Обещал оплатить', disputes: 'Оспаривает начисления', other: 'Иное',
};
const TASK_KINDS = {
  call: 'Позвонить', claim: 'Претензия', check_payment: 'Проверить оплату', contacts: 'Уточнить контакты',
  decision: 'Принять решение', legal: 'Юридическая работа', other: 'Другое',
};
const PRIORITY_LEVELS = { high: 'Высокий', medium: 'Средний', low: 'Низкий' };

const DEFAULT_CFG = {
  claim_days: 30,          // срок ожидания оплаты после претензии (как в таймере «30 дней» программы)
  limit_years: 3,          // общий срок исковой давности (ст. 196 ГК РФ) — проверьте у юриста организации
  limit_warn_days: 120,    // за сколько дней до истечения давности поднимать тревогу
  no_contact_days: 14,     // «давно не было контакта»
  auto_open: true,         // автоматически открывать дела по должникам при загрузке реестра
  plan_grace_days: 5,      // допустимая просрочка платежа по рассрочке до «нарушен»
};

// ---------- даты ----------
const pad = (n) => String(n).padStart(2, '0');
/** Локальная дата в формате YYYY-MM-DD. */
const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** Разбор «ДД.ММ.ГГГГ», «ГГГГ-ММ-ДД» и «ГГГГ-ММ-ДД ЧЧ:ММ:СС» (время SQLite — UTC) в Date (локальная полночь для дат без времени). */
function parseDate(s) {
  if (s instanceof Date) return isNaN(s) ? null : s;
  const t = String(s || '').trim();
  let m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(t);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
  if (m) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0)));
  return null;
}
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
/** Целое число дней от a до b (по календарным датам). */
const daysBetween = (a, b) => Math.round((startOfDay(parseDate(b)) - startOfDay(parseDate(a))) / 86400000);
function addDays(iso, n) { const d = parseDate(iso); d.setDate(d.getDate() + n); return isoDay(d); }
function addMonths(iso, n) {
  const d = parseDate(iso); const day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, last));
  return isoDay(d);
}
const fmtRu = (iso) => { const d = parseDate(iso); return d ? `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}` : ''; };
const fmtRub = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------- возраст долга и исковая давность ----------
const AGING_BUCKETS = [
  { id: 'b0', title: 'до 30 дн.', max: 30 },
  { id: 'b1', title: '31–90 дн.', max: 90 },
  { id: 'b2', title: '91–180 дн.', max: 180 },
  { id: 'b3', title: '181–365 дн.', max: 365 },
  { id: 'b4', title: 'свыше года', max: Infinity },
];
const agingBucket = (days) => AGING_BUCKETS.find((b) => days <= b.max) || AGING_BUCKETS[AGING_BUCKETS.length - 1];

/** Самый ранний период начисления среди строк долга → «возраст» долга в днях (от 1-го числа месяца периода). */
function oldestPeriod(periods) {
  let best = null;
  for (const p of periods || []) { const d = parseDate(p); if (d && (!best || d < best)) best = d; }
  return best ? isoDay(best) : '';
}
function debtAgeDays(oldestIso, now = new Date()) { return oldestIso ? Math.max(0, daysBetween(oldestIso, isoDay(now))) : 0; }

/**
 * Исковая давность по самому раннему периоду: платёж за период обычно должен быть внесён до 10-го числа следующего месяца,
 * давность начинает течь со дня, когда кредитор узнал о нарушении. Для приоритизации берём консервативную оценку:
 * начало течения = 1-е число месяца, следующего за периодом + 10 дней. Это ориентир для оператора, а не юридическое заключение.
 */
function limitationInfo(oldestIso, now = new Date(), cfg = DEFAULT_CFG) {
  if (!oldestIso) return { known: false, status: 'unknown', expiresOn: '', daysLeft: null };
  const start = addDays(addMonths(oldestIso, 1), 10);
  const expiresOn = addMonths(start, 12 * cfg.limit_years);
  const daysLeft = daysBetween(isoDay(now), expiresOn);
  const status = daysLeft < 0 ? 'expired' : daysLeft <= cfg.limit_warn_days ? 'warn' : 'ok';
  return { known: true, status, expiresOn, daysLeft };
}

// ---------- скоринг приоритета ----------
/**
 * Приоритет взыскания 0–100 с объяснением по факторам (оператор видит, почему дело «горячее»).
 * ctx: { total, oldestPeriod, stage, claimSentAt, claimDelivered, brokenPromises, pendingPromise, planStatus,
 *        lastActivityAt, hasEmail, hasPhone }
 */
function scoreCase(ctx, now = new Date(), cfg = DEFAULT_CFG) {
  const f = [];
  const add = (points, label, tone = 'neutral') => { if (points) f.push({ points, label, tone }); };
  const total = Number(ctx.total) || 0;
  if (total <= EPS) return { score: 0, level: 'low', factors: [], ageDays: 0, limitation: limitationInfo(ctx.oldestPeriod, now, cfg) };   // долга нет — приоритета нет

  const amt = total >= 100000 ? 30 : total >= 50000 ? 24 : total >= 20000 ? 18 : total >= 5000 ? 12 : total > EPS ? 5 : 0;
  add(amt, `Сумма долга ${fmtRub(total)} ₽`);

  const age = debtAgeDays(ctx.oldestPeriod, now);
  const ageP = age > 365 ? 25 : age > 180 ? 20 : age > 90 ? 14 : age > 30 ? 8 : age > 0 ? 2 : 0;
  add(ageP, `Возраст долга ${age} дн.`);

  const lim = limitationInfo(ctx.oldestPeriod, now, cfg);
  if (lim.status === 'warn') add(20, `Давность по ранним периодам истекает через ${lim.daysLeft} дн.`, 'bad');
  else if (lim.status === 'expired') add(0, 'Давность по ранним периодам истекла — часть долга может быть не взыскана', 'bad');

  const claimDays = ctx.claimSentAt ? daysBetween(isoDay(parseDate(ctx.claimSentAt)), isoDay(now)) : null;
  if (claimDays !== null && claimDays >= cfg.claim_days && total > EPS) add(15, `Срок по претензии (${cfg.claim_days} дн.) истёк, долг не погашен`, 'bad');
  else if (claimDays === null && age > 90) add(10, 'Претензия ещё не направлялась', 'warn');

  if (ctx.brokenPromises) add(Math.min(20, 10 * ctx.brokenPromises), `Нарушенных обещаний: ${ctx.brokenPromises}`, 'bad');

  const stageActive = ctx.stage && ctx.stage !== 'identified';
  if (stageActive && ctx.lastActivityAt) {
    const quiet = daysBetween(isoDay(parseDate(ctx.lastActivityAt)), isoDay(now));
    if (quiet >= cfg.no_contact_days) add(8, `Нет активности ${quiet} дн.`, 'warn');
  }
  if (!ctx.hasEmail && !ctx.hasPhone) add(5, 'Нет контактов должника', 'warn');
  if (ctx.planStatus === 'active') add(-20, 'Действует график рассрочки', 'good');
  else if (ctx.pendingPromise) add(-10, 'Есть обещание оплаты в срок', 'good');

  const score = Math.max(0, Math.min(100, f.reduce((a, x) => a + x.points, 0)));
  return { score, level: score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low', factors: f, ageDays: age, limitation: lim };
}

// ---------- рекомендации ----------
/** Следующее рекомендуемое действие. ctx — как в scoreCase + { claimExpired, claimExpiresOn, planOverdue, pendingPromiseDate }. */
function suggestNextAction(ctx, now = new Date()) {
  const today = isoDay(now);
  if (!ctx.hasEmail && !ctx.hasPhone) return { kind: 'contacts', title: 'Уточнить контакты должника', dueDate: today, why: 'Нет ни email, ни телефона' };
  if (ctx.planOverdue) return { kind: 'call', title: 'Связаться: просрочен платёж по рассрочке', dueDate: today, why: 'Платёж по графику не поступил' };
  if (ctx.stage === 'legal') return { kind: 'legal', title: 'Подготовить пакет документов для суда', dueDate: today, why: 'Дело передано юристам' };
  if (ctx.stage === 'claim_sent') {
    if (ctx.claimExpired) return { kind: 'decision', title: 'Решить: рассрочка или передача юристам', dueDate: today, why: 'Срок по претензии истёк' };
    return { kind: 'check_payment', title: 'Проверить оплату по претензии', dueDate: ctx.claimExpiresOn || today, why: 'Идёт срок ожидания оплаты' };
  }
  if (ctx.stage === 'negotiation') {
    if (ctx.pendingPromiseDate) return { kind: 'check_payment', title: 'Проверить оплату по обещанию', dueDate: ctx.pendingPromiseDate, why: 'Должник обещал оплатить' };
    return { kind: 'call', title: 'Согласовать срок оплаты или график', dueDate: today, why: 'Переговоры без зафиксированных договорённостей' };
  }
  if (ctx.stage === 'reminder') return { kind: 'claim', title: 'Направить претензию', dueDate: today, why: 'Напоминание не привело к оплате' };
  return { kind: 'call', title: 'Связаться с должником', dueDate: today, why: 'Первичный контакт' };
}

/** Готовность к передаче юристам. required — обязательные пункты; остальные — предупреждения. */
function legalReadiness(ctx, now = new Date(), cfg = DEFAULT_CFG) {
  const items = [];
  const claimDays = ctx.claimSentAt ? daysBetween(isoDay(parseDate(ctx.claimSentAt)), isoDay(now)) : null;
  const lim = limitationInfo(ctx.oldestPeriod, now, cfg);
  items.push({ key: 'claim', required: true, ok: claimDays !== null, label: 'Претензия направлена', hint: 'Отправьте претензию из раздела «Претензии»' });
  items.push({ key: 'term', required: true, ok: claimDays !== null && claimDays >= cfg.claim_days, label: `Срок ожидания (${cfg.claim_days} дн.) истёк`, hint: claimDays === null ? '' : `Прошло ${claimDays} дн.` });
  items.push({ key: 'debt', required: true, ok: (Number(ctx.total) || 0) > EPS, label: 'Долг не погашен', hint: '' });
  items.push({ key: 'plan', required: true, ok: ctx.planStatus !== 'active' && !ctx.pendingPromise, label: 'Нет действующей рассрочки и обещаний', hint: 'Отмените график или дождитесь срока обещания' });
  items.push({ key: 'delivery', required: false, ok: !!ctx.claimDelivered, label: 'Есть подтверждение доставки претензии', hint: 'Нажмите «Проверить уведомления» в разделе Outlook' });
  items.push({ key: 'limit', required: false, ok: lim.status !== 'expired', label: 'Исковая давность не истекла', hint: lim.status === 'expired' ? 'Проверьте у юриста, какая часть долга не пропущена' : lim.status === 'warn' ? `Истекает ${fmtRu(lim.expiresOn)}` : '' });
  items.push({ key: 'ident', required: false, ok: !!(ctx.hasInn || ctx.hasAddress), label: 'Есть ИНН или адрес помещения', hint: 'Заполните карточку потребителя' });
  const ready = items.filter((i) => i.required).every((i) => i.ok);
  return { ready, items, warnings: items.filter((i) => !i.required && !i.ok).length };
}

// ---------- рассрочка ----------
/** График платежей: равные суммы, остаток копеек — в последний платёж. monthly=true — ежемесячно (день сохраняется), иначе каждые stepDays. */
function buildSchedule({ total, count, firstDate, monthly = true, stepDays = 30 }) {
  const n = Math.floor(Number(count));
  const sum = round2(Number(total));
  if (!(sum > 0)) throw new Error('Сумма рассрочки должна быть больше нуля');
  if (!(n >= 1 && n <= 36)) throw new Error('Количество платежей — от 1 до 36');
  if (!parseDate(firstDate)) throw new Error('Укажите дату первого платежа');
  const first = isoDay(parseDate(firstDate));
  const each = Math.floor((sum / n) * 100) / 100;
  const items = [];
  let rest = sum;
  for (let i = 0; i < n; i++) {
    const amount = i === n - 1 ? round2(rest) : each;
    rest = round2(rest - amount);
    items.push({ dueDate: monthly ? addMonths(first, i) : addDays(first, i * stepDays), amount });
  }
  return items;
}

// ---------- тексты обращений ----------
const MESSAGE_KINDS = { sms: 'SMS', email: 'Письмо-напоминание', call: 'Скрипт звонка' };
/** Нейтральные деловые тексты без угроз и давления. ctx: { name, total, debt, penalty, supplier, contract, payBy, phone } */
function renderMessage(kind, ctx = {}) {
  const name = String(ctx.name || '').trim() || 'уважаемый потребитель';
  const sum = fmtRub(ctx.total);
  const supplier = ctx.supplier || 'обслуживающая организация';
  const contract = ctx.contract ? ` по договору ${ctx.contract}` : '';
  const payBy = ctx.payBy ? ` до ${fmtRu(ctx.payBy)}` : '';
  if (kind === 'sms') {
    return `${supplier}: по Вашему лицевому счёту${contract} числится задолженность ${sum} руб. Просим погасить её${payBy}. Если оплата уже внесена — игнорируйте сообщение.`;
  }
  if (kind === 'email') {
    return `Здравствуйте, ${name}!\n\n${supplier} сообщает, что по Вашему лицевому счёту${contract} по состоянию на ${fmtRu(isoDay(ctx.now || new Date()))} числится задолженность за жилищно-коммунальные услуги: ${sum} руб. (основной долг ${fmtRub(ctx.debt)} руб., пени ${fmtRub(ctx.penalty)} руб.).\n\nПросим погасить задолженность${payBy}. Если оплата уже произведена, пожалуйста, сообщите дату и способ платежа, мы проверим поступление. При затруднениях с оплатой Вы можете обратиться к нам для согласования графика платежей.\n\nС уважением, ${supplier}`;
  }
  if (kind === 'call') {
    return `1. Представьтесь: «Здравствуйте, меня зовут …, ${supplier}». Уточните, что говорите с ${name} (или с представителем по доверенности).\n2. Сообщите сумму: задолженность по ЖКУ${contract} — ${sum} руб. Предложите сверить данные.\n3. Выясните причину: не получал квитанции / оспаривает начисления / временные трудности / оплатил, но не отразилось.\n4. Зафиксируйте договорённость: дата и сумма платежа${payBy ? ' (ориентир: ' + payBy.trim() + ')' : ''} либо предложите график рассрочки.\n5. Уточните актуальные телефон и email, подтвердите, куда направлять документы.\n6. Резюмируйте договорённость и внесите результат звонка в карточку дела (исход звонка + обещание).`;
  }
  throw new Error('Неизвестный вид текста');
}

module.exports = {
  EPS, round2, DEFAULT_CFG, STAGES, STAGE_IDS, STAGE_TITLE, CLOSE_REASONS, ACTIVITY_KINDS, USER_ACTIVITY_KINDS, CALL_OUTCOMES, TASK_KINDS, PRIORITY_LEVELS,
  AGING_BUCKETS, MESSAGE_KINDS,
  isoDay, parseDate, daysBetween, addDays, addMonths, fmtRu, fmtRub,
  agingBucket, oldestPeriod, debtAgeDays, limitationInfo, scoreCase, suggestNextAction, legalReadiness, buildSchedule, renderMessage,
};
