// CRM — дела должников. Подключается после app.js и использует его утилиты через window.ucUi.
(() => {
  'use strict';
  const ui = window.ucUi, uc = window.uc;
  if (!ui || !uc) return;
  const { $, $$, esc, money, fmtDate, toast, run, ok, modal, closeModal, ask, confirmBox, sortBy, initSort, debounce } = ui;

  // ---------- состояние ----------
  let meta = null, me = '', assignees = [], aoList = [];
  let tab = 'queue';
  const st = {
    queueAssignee: '', dashDays: 30, dashAo: '',
    f: { search: '', assignee: '', ao: '', level: '', flag: '', stage: '', minDebt: '' },
    sort: { key: '', dir: 'asc' }, selected: new Set(), cases: [],
  };

  // ---------- даты и форматирование ----------
  const pad = (n) => String(n).padStart(2, '0');
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayIso = () => isoOf(new Date());
  const toDate = (iso) => new Date(iso + 'T00:00:00');
  const dayDiff = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
  const addDays = (iso, n) => { const d = toDate(iso); d.setDate(d.getDate() + n); return isoOf(d); };
  const fmtDay = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('.') : '');
  const rub = (n) => money(n) + ' ₽';
  const short = (n) => { const a = Math.abs(n); return a >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} млн ₽` : a >= 1e3 ? `${Math.round(n / 1e3)} тыс ₽` : `${Math.round(n)} ₽`; };
  const stageTitle = (id) => ((meta.stages.find((s) => s.id === id) || {}).title) || id;
  const stagePill = (id) => `<span class="crm-stage s-${esc(id)}">${esc(stageTitle(id))}</span>`;
  const scorePill = (c) => `<span class="crm-score ${esc(c.level)}" title="Приоритет взыскания: ${c.score} из 100">${c.score}</span>`;
  const initials = (n) => String(n || '').split(/\s+/).filter(Boolean).slice(0, 2).map((x) => x[0].toUpperCase()).join('');

  /** Чипы-индикаторы дела: срок претензии, давность, просрочки, контакты. */
  function chips(c) {
    const out = [];
    if (c.claim_sent_at && c.claim_expires_on) {
      const left = dayDiff(todayIso(), c.claim_expires_on);
      out.push(left < 0 || c.claim_expired ? '<span class="tag err">срок претензии истёк</span>' : `<span class="tag ${left <= 7 ? 'warn' : 'ok'}">претензия: ещё ${left} дн.</span>`);
    }
    if (c.limitation && c.limitation.status === 'warn') out.push(`<span class="tag err" title="Истекает ${esc(fmtDay(c.limitation.expiresOn))}">давность: ${c.limitation.daysLeft} дн.</span>`);
    if (c.limitation && c.limitation.status === 'expired') out.push('<span class="tag err">давность истекла</span>');
    if (c.overdue_tasks) out.push(`<span class="tag warn">просрочено задач: ${c.overdue_tasks}</span>`);
    if (c.broken_promises || c.plan_overdue) out.push('<span class="tag err">нарушены договорённости</span>');
    if (!c.open_tasks && c.stage !== 'legal') out.push('<span class="tag">нет следующего шага</span>');
    return out.join('');
  }

  // ---------- каркас ----------
  let lastCtx = null, pendingCase = 0;
  async function loadCrm() {
    const vc = ui.viewCtx();
    if (vc && vc !== lastCtx && Object.keys(vc).length) {
      lastCtx = vc;
      st.f = { search: vc.search || '', assignee: vc.assignee || '', ao: vc.ao || '', level: vc.level || '', flag: vc.flag || '', stage: vc.stage || '', minDebt: '' };
      if (vc.flag || vc.stage || vc.level || vc.search || vc.assignee || vc.ao) tab = 'list';
      if (vc.caseId) pendingCase = vc.caseId;
    }
    if (!meta) {
      meta = await run(() => uc.crmMeta());
      if (!meta) return;
      me = (await run(() => uc.crmMe())) || '';
    }
    assignees = (await run(() => uc.crmAssignees())) || [];
    const as = (await run(() => uc.aoStats())) || [];
    aoList = as.map((r) => r.ao || '').filter((x, i, a) => a.indexOf(x) === i);
    renderShell();
    await renderTab();
    refreshBadge();
    if (pendingCase) { const id = pendingCase; pendingCase = 0; caseTab = 'overview'; openCase(id); }
  }
  function renderShell() {
    const tabs = [['queue', 'Моя работа'], ['dash', 'Дашборд'], ['board', 'Доска'], ['list', 'Список дел']];
    $('#crm-root').innerHTML = `
      <div class="toolbar"><div><h2>CRM — досудебная работа с должниками</h2><p>Дела открываются автоматически по реестру; претензии, оплаты и просрочки двигают стадии сами</p></div>
        <div class="tools"><button class="secondary" id="crm-sync" title="Открыть дела по новым должникам, учесть оплаты и закрыть погашенные">↻ Обновить из реестра</button><button class="secondary" id="crm-settings">⚙ Параметры</button></div></div>
      <div class="main-tabs" id="crm-tabs">${tabs.map(([id, t]) => `<button class="main-tab ${tab === id ? 'active' : ''}" data-ctab="${id}">${t}</button>`).join('')}</div>
      <div id="crm-body"></div>`;
    $$('[data-ctab]').forEach((b) => (b.onclick = () => setTab(b.dataset.ctab)));
    $('#crm-sync').onclick = async () => {
      const r = await run(() => uc.crmSync());
      if (r) { toast(`Дел открыто: ${r.opened}, закрыто: ${r.closed}, оплат учтено: ${r.payments}`); loadCrm(); }
    };
    $('#crm-settings').onclick = settingsForm;
  }
  function setTab(t) { tab = t; $$('[data-ctab]').forEach((b) => b.classList.toggle('active', b.dataset.ctab === t)); renderTab(); }
  async function renderTab() {
    const body = $('#crm-body'); if (!body) return;
    body.innerHTML = '<div class="hint">Загрузка…</div>';
    if (tab === 'queue') await renderQueue(); else if (tab === 'dash') await renderDash(); else if (tab === 'board') await renderBoard(); else await renderList();
  }
  async function refreshBadge() {
    const b = await run(() => uc.crmBadge()); const el = $('#crm-badge'); if (!b || !el) return;
    const n = b.overdue + b.today;
    el.classList.toggle('hidden', !n); el.textContent = n; el.classList.toggle('red', b.overdue > 0);
    el.title = `Просрочено задач: ${b.overdue}, на сегодня: ${b.today}`;
  }

  // ---------- общие фильтры (доска и список) ----------
  const assigneeOptions = (cur, withNone = true) => `<option value="">Все ответственные</option>${me ? `<option value="${esc(me)}" ${cur === me ? 'selected' : ''}>Мои дела (${esc(me)})</option>` : ''}${withNone ? `<option value="__none__" ${cur === '__none__' ? 'selected' : ''}>Не назначены</option>` : ''}${assignees.filter((a) => a !== me).map((a) => `<option value="${esc(a)}" ${cur === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}`;
  const FLAGS = [['', 'Все дела'], ['claim_expired', 'Срок претензии истёк'], ['limitation', 'Риск исковой давности'], ['broken', 'Нарушены обещания / график'], ['overdue_tasks', 'Просроченные задачи'], ['no_task', 'Нет следующего шага'], ['no_contacts', 'Нет контактов'], ['high', 'Высокий приоритет']];
  function filterBar(withStage) {
    const f = st.f;
    return `<div class="searchbar crm-filters"><span>⌕</span><input id="cf-search" placeholder="Поиск: ФИО / организация, email, ИНН, поставщик" value="${esc(f.search)}">
      <select id="cf-ao"><option value="">Все АО</option>${aoList.map((a) => `<option value="${esc(a || '__none__')}" ${f.ao === (a || '__none__') ? 'selected' : ''}>${esc(a || 'Без АО')}</option>`).join('')}</select>
      <select id="cf-assignee">${assigneeOptions(f.assignee)}</select>
      ${withStage ? `<select id="cf-stage"><option value="">Все стадии</option>${meta.stages.map((s) => `<option value="${s.id}" ${f.stage === s.id ? 'selected' : ''}>${esc(s.title)}</option>`).join('')}</select>` : ''}
      <select id="cf-level"><option value="">Любой приоритет</option>${Object.entries(meta.levels).map(([k, v]) => `<option value="${k}" ${f.level === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>
      <select id="cf-flag">${FLAGS.map(([k, v]) => `<option value="${k}" ${f.flag === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></div>`;
  }
  function bindFilters(reload) {
    const on = (id, key, ev = 'change') => { const el = $('#' + id); if (el) el.addEventListener(ev, () => { st.f[key] = el.value; reload(); }); };
    const s = $('#cf-search'); if (s) s.addEventListener('input', debounce(() => { st.f.search = s.value; reload(); }, 300));
    on('cf-ao', 'ao'); on('cf-assignee', 'assignee'); on('cf-stage', 'stage'); on('cf-level', 'level'); on('cf-flag', 'flag');
  }
  const queryOf = () => ({ search: st.f.search, assignee: st.f.assignee, ao: st.f.ao, level: st.f.level, flag: st.f.flag, stage: st.f.stage, minDebt: Number(st.f.minDebt) || 0 });

  // ================= МОЯ РАБОТА =================
  async function renderQueue() {
    const q = await run(() => uc.crmQueue({ assignee: st.queueAssignee })); if (!q) return;
    const a = q.attention;
    const taskRows = (list) => list.map((t) => `<tr>
      <td style="width:44px"><button class="secondary small" data-tdone="${t.id}" title="Отметить выполненной">✓</button></td>
      <td><b>${esc(t.title)}</b><small>${esc(t.consumer_name)} · ${esc(stageTitle(t.stage))}</small></td>
      <td>${esc(fmtDay(t.due_date))}</td><td class="num">${rub(t.total)}</td><td><span class="crm-dot ${esc(t.level)}" title="Приоритет дела: ${esc(meta.levels[t.level] || '')}"></span></td>
      <td class="row-actions"><button class="secondary small" data-tshift="${t.id}:1" title="Перенести на завтра">+1 дн.</button><button class="secondary small" data-tshift="${t.id}:7" title="Перенести на неделю">+7 дн.</button><button class="primary small" data-case="${t.case_id}">Дело</button></td></tr>`).join('');
    const section = (title, list, cls) => `<div class="panel crm-sec ${cls}"><h3>${title} <span class="crm-count">${list.length}</span></h3>${list.length ? `<div class="table-wrap"><table><tbody>${taskRows(list)}</tbody></table></div>` : '<p class="hint" style="margin:8px 0 0">Нет задач</p>'}</div>`;
    const tiles = [
      ['Срок претензии истёк', a.claimExpired, 'claim_expired', 'err', 'Решить: рассрочка или юристам'],
      ['Нарушены обещания / график', a.brokenPlans, 'broken', 'err', 'Связаться с должником'],
      ['Давность под угрозой', a.limitation, 'limitation', 'err', 'Срочно определить дальнейшие действия'],
      ['Высокий приоритет', a.highPriority, 'high', 'warn', 'Самые «горячие» дела'],
      ['Нет следующего шага', a.noNextStep, 'no_task', 'warn', 'Назначьте действие'],
      ['Нет контактов', a.noContacts, 'no_contacts', '', 'Уточнить email или телефон'],
    ];
    $('#crm-body').innerHTML = `
      <div class="filters" style="align-items:center"><label class="hint" style="margin:0">Показывать:</label><select id="q-assignee">${assigneeOptions(st.queueAssignee, false).replace('Все ответственные', 'Все исполнители')}</select></div>
      <div class="an-kpis"><div class="an-kpi"><span>Просрочено</span><b class="${q.overdue.length ? 'crm-red' : ''}">${q.overdue.length}</b><small>задач</small></div><div class="an-kpi"><span>На сегодня</span><b>${q.today.length}</b><small>задач</small></div><div class="an-kpi"><span>Ближайшие 7 дней</span><b>${q.week.length}</b><small>задач</small></div><div class="an-kpi"><span>Позже</span><b>${q.later}</b><small>задач</small></div></div>
      <h4 style="margin:6px 0 8px">Требует внимания</h4>
      <div class="crm-tiles">${tiles.map(([label, list, flag, tone, hint]) => `<button class="crm-tile ${list.length ? tone : 'zero'}" data-flag="${flag}"><b>${list.length}</b><span>${label}</span><small>${list.length ? `${short(list.reduce((s, c) => s + c.total, 0))} · ${hint}` : 'всё в порядке'}</small></button>`).join('')}</div>
      ${section('Просрочено', q.overdue, 'bad')}${section('Сегодня', q.today, '')}${section('В ближайшие 7 дней', q.week, '')}`;
    $('#q-assignee').onchange = (e) => { st.queueAssignee = e.target.value === '__none__' ? '' : e.target.value; renderQueue(); };
    $$('[data-flag]').forEach((b) => (b.onclick = () => { st.f = { search: '', assignee: st.queueAssignee, ao: '', level: '', flag: b.dataset.flag, stage: '', minDebt: '' }; setTab('list'); }));
    bindTaskButtons(() => { renderQueue(); refreshBadge(); });
    $$('[data-case]').forEach((b) => (b.onclick = () => openCase(Number(b.dataset.case))));
  }
  function bindTaskButtons(after) {
    $$('[data-tdone]').forEach((b) => (b.onclick = async () => { if (ok(await run(() => uc.crmTaskUpdate({ id: Number(b.dataset.tdone), status: 'done' }), 'Задача выполнена'))) after(); }));
    $$('[data-tshift]').forEach((b) => (b.onclick = async () => {
      const [id, n] = b.dataset.tshift.split(':').map(Number);
      const due = addDays(todayIso(), n);
      if (ok(await run(() => uc.crmTaskUpdate({ id, due_date: due }), `Срок: ${fmtDay(due)}`))) after();
    }));
  }

  // ================= ДАШБОРД =================
  const bar = (label, text, pct, cls = '', sub = '') => `<div class="crm-bar"><div class="crm-bar-h"><span>${label}</span><b>${text}</b></div><div class="crm-bar-t"><i class="${cls}" style="width:${Math.max(pct > 0 ? 2 : 0, Math.min(100, pct))}%"></i></div>${sub ? `<small>${sub}</small>` : ''}</div>`;
  async function renderDash() {
    const d = await run(() => uc.crmDashboard({ days: st.dashDays, ao: st.dashAo })); if (!d) return;
    const maxStage = Math.max(1, ...d.byStage.map((s) => s.sum)), maxAge = Math.max(1, ...d.aging.map((s) => s.sum));
    const kpi = (label, value, sub, cls = '', attr = '') => `<div class="an-kpi ${cls}" ${attr}><span>${label}</span><b>${value}</b><small>${sub || '&nbsp;'}</small></div>`;
    $('#crm-body').innerHTML = `
      <div class="filters" style="align-items:center"><select id="d-ao"><option value="">Все АО</option>${aoList.map((a) => `<option value="${esc(a || '__none__')}" ${st.dashAo === (a || '__none__') ? 'selected' : ''}>${esc(a || 'Без АО')}</option>`).join('')}</select>
        <select id="d-days">${[7, 30, 90, 365].map((n) => `<option value="${n}" ${st.dashDays === n ? 'selected' : ''}>За ${n} дн.</option>`).join('')}</select></div>
      <div class="an-kpis">
        ${kpi('Дел в работе', d.open, `${short(d.inWork)} долга и пени`)}
        ${kpi(`Собрано за ${d.days} дн.`, short(d.collected.amount), `оплат учтено: ${d.collected.payments}`)}
        ${kpi('Исполнение обещаний', d.promises.rate === null ? '—' : d.promises.rate + '%', `выполнено ${d.promises.kept}, нарушено ${d.promises.broken}`)}
        ${kpi('Просрочено задач', d.tasks.overdue, `дел без следующего шага: ${d.tasks.noTask}`, d.tasks.overdue ? 'click' : '', 'data-go="overdue_tasks"')}
        ${kpi('Срок претензии истёк', d.claimExpired.count, short(d.claimExpired.sum), d.claimExpired.count ? 'click' : '', 'data-go="claim_expired"')}
        ${kpi('Давность под угрозой', d.limitation.warn.count, short(d.limitation.warn.sum), d.limitation.warn.count ? 'click' : '', 'data-go="limitation"')}
        ${kpi('Давность истекла', d.limitation.expired.count, short(d.limitation.expired.sum) + ' — оценить с юристом')}
        ${kpi('Высокий приоритет', d.levels.high, `средний ${d.levels.medium}, низкий ${d.levels.low}`, d.levels.high ? 'click' : '', 'data-go="high"')}
      </div>
      <div class="crm-cols">
        <div class="panel"><h3>Воронка по стадиям</h3><p class="hint" style="margin:4px 0 12px">Сумма долга и пени по стадиям работы</p>${d.byStage.map((s) => bar(esc(s.title), `${s.count} · ${short(s.sum)}`, (s.sum / maxStage) * 100, 'st-' + s.stage)).join('')}</div>
        <div class="panel"><h3>Возраст долга</h3><p class="hint" style="margin:4px 0 12px">По самому раннему неоплаченному периоду</p>${d.aging.map((s, i) => bar(esc(s.title), `${s.count} · ${short(s.sum)}`, (s.sum / maxAge) * 100, i >= 3 ? 'bad' : i === 2 ? 'warn' : '')).join('')}</div>
      </div>
      <div class="crm-cols">
        <div class="panel"><h3>Загрузка ответственных</h3><div class="table-wrap"><table><thead><tr><th>Ответственный</th><th class="num">Дел</th><th class="num">Сумма</th><th class="num">Просрочено задач</th></tr></thead><tbody>${d.byAssignee.map((r) => `<tr><td><b>${esc(r.assignee)}</b></td><td class="num">${r.count}</td><td class="num">${short(r.sum)}</td><td class="num ${r.overdueTasks ? 'crm-red' : ''}">${r.overdueTasks}</td></tr>`).join('') || '<tr><td colspan="4" class="empty-state">Нет открытых дел</td></tr>'}</tbody></table></div></div>
        <div class="panel"><h3>По административным округам</h3><div class="table-wrap"><table><thead><tr><th>АО</th><th class="num">Дел</th><th class="num">Сумма</th></tr></thead><tbody>${d.byAo.map((r) => `<tr><td><b>${esc(r.ao)}</b></td><td class="num">${r.count}</td><td class="num">${short(r.sum)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty-state">Нет данных</td></tr>'}</tbody></table></div>
        <h4 style="margin:16px 0 6px">Закрыто за период</h4>${d.closed.length ? d.closed.map((x) => `<span class="tag ${x.reason === 'paid' || x.reason === 'plan_done' ? 'ok' : ''}">${esc(x.title)}: ${x.count}</span>`).join('') : '<p class="hint" style="margin:0">Закрытых дел нет</p>'}</div>
      </div>`;
    $('#d-ao').onchange = (e) => { st.dashAo = e.target.value; renderDash(); };
    $('#d-days').onchange = (e) => { st.dashDays = Number(e.target.value); renderDash(); };
    $$('[data-go]').forEach((b) => (b.onclick = () => { st.f = { search: '', assignee: '', ao: st.dashAo, level: '', flag: b.dataset.go, stage: '', minDebt: '' }; setTab('list'); }));
  }

  // ================= ДОСКА =================
  const BOARD_LIMIT = 60;
  async function renderBoard() {
    $('#crm-body').innerHTML = `${filterBar(false)}<div id="board-box"><div class="hint">Загрузка…</div></div>`;
    bindFilters(loadBoard);
    await loadBoard();
  }
  async function loadBoard() {
    const rows = await run(() => uc.crmCases({ ...queryOf(), stage: '' })); if (!rows) return;
    const box = $('#board-box'); if (!box) return;
    box.innerHTML = `<div class="crm-board">${meta.stages.map((s) => {
      const col = rows.filter((c) => c.stage === s.id);
      const sum = col.reduce((a, c) => a + c.total, 0);
      return `<div class="crm-col" data-stage="${s.id}"><div class="crm-col-h"><b>${esc(s.title)}</b><span>${col.length}</span></div><small class="crm-col-s">${short(sum)} · ${esc(s.hint)}</small>
        <div class="crm-col-body">${col.slice(0, BOARD_LIMIT).map(cardHtml).join('') || '<div class="crm-empty">Нет дел</div>'}${col.length > BOARD_LIMIT ? `<div class="crm-empty">…ещё ${col.length - BOARD_LIMIT} — откройте «Список дел»</div>` : ''}</div></div>`;
    }).join('')}</div><div class="hint">Перетащите карточку в другую колонку, чтобы сменить стадию. Передача в «Юристам» проверяет готовность дела.</div>`;
    $$('.crm-card', box).forEach((el) => {
      el.onclick = () => openCase(Number(el.dataset.id));
      el.ondragstart = (e) => { e.dataTransfer.setData('text/plain', el.dataset.id); e.dataTransfer.effectAllowed = 'move'; el.classList.add('drag'); };
      el.ondragend = () => el.classList.remove('drag');
    });
    $$('.crm-col', box).forEach((col) => {
      col.ondragover = (e) => { e.preventDefault(); col.classList.add('over'); };
      col.ondragleave = () => col.classList.remove('over');
      col.ondrop = async (e) => {
        e.preventDefault(); col.classList.remove('over');
        const id = Number(e.dataTransfer.getData('text/plain')); const stage = col.dataset.stage;
        const c = rows.find((x) => x.id === id); if (!c || c.stage === stage) return;
        if (await moveStage(id, stage)) { loadBoard(); refreshBadge(); }
      };
    });
  }
  const cardHtml = (c) => `<div class="crm-card lvl-${esc(c.level)}" draggable="true" data-id="${c.id}">
    <div class="crm-card-h"><b>${esc(c.consumer_name)}</b>${scorePill(c)}</div>
    <div class="crm-card-m"><span>${rub(c.total)}</span><span>${c.age_days} дн.</span></div>
    <div class="crm-card-c">${chips(c)}</div>
    <div class="crm-card-f"><small>${esc(String(c.suppliers || '').split(',')[0])}</small>${c.assignee ? `<span class="avatar sm" title="${esc(c.assignee)}">${esc(initials(c.assignee))}</span>` : ''}</div></div>`;

  /** Смена стадии с проверкой готовности к передаче юристам. true — стадия изменена. */
  async function moveStage(id, stage, force = false) {
    try { await uc.crmStage({ id, stage, force }); toast(`Стадия: ${stageTitle(stage)}`); return true; }
    catch (e) {
      if (e.code === 'NOT_READY' && !force) {
        if (await confirmBox({ title: 'Дело не готово к передаче юристам', text: esc(e.message) + ' Передать всё равно?', ok: 'Да, передать', danger: true })) return moveStage(id, stage, true);
        return false;
      }
      toast(e.message); return false;
    }
  }

  // ================= СПИСОК =================
  async function renderList() {
    $('#crm-body').innerHTML = `${filterBar(true)}
      <div class="filters" style="align-items:center"><label class="hint" style="margin:0">Долг от, ₽</label><input id="cf-min" type="number" min="0" style="width:110px" value="${esc(st.f.minDebt)}"><span class="grow" style="flex:1"></span><button class="secondary" id="cl-export">⇩ В Excel</button></div>
      <div id="crm-bulk"></div>
      <div class="table-wrap"><table id="crm-table"><thead><tr><th style="width:30px"><input type="checkbox" id="cl-all"></th><th data-sort="score" style="width:62px">ПРИОР.</th><th data-sort="name">ДОЛЖНИК</th><th data-sort="stage">СТАДИЯ</th><th class="num" data-sort="total">ДОЛГ + ПЕНИ</th><th data-sort="age">ВОЗРАСТ</th><th data-sort="claim">ПРЕТЕНЗИЯ</th><th data-sort="next">СЛЕД. ШАГ</th><th data-sort="assignee">ОТВЕТСТВЕННЫЙ</th></tr></thead><tbody id="cl-rows"></tbody></table></div><div class="hint" id="cl-count"></div>`;
    bindFilters(loadList);
    $('#cf-min').addEventListener('input', debounce((e) => { st.f.minDebt = e.target.value; loadList(); }, 300));
    $('#cl-export').onclick = exportList;
    await loadList();
  }
  const LIST_SORT = {
    score: (c) => c.score, name: (c) => c.consumer_name, stage: (c) => meta.stages.findIndex((s) => s.id === c.stage), total: (c) => c.total, age: (c) => c.age_days,
    claim: (c) => (c.claim_expires_on ? dayDiff(todayIso(), c.claim_expires_on) : null), next: (c) => c.next_task_date || null, assignee: (c) => c.assignee,
  };
  async function loadList() {
    st.cases = (await run(() => uc.crmCases(queryOf()))) || [];
    st.selected = new Set([...st.selected].filter((id) => st.cases.some((c) => c.id === id)));
    drawList();
  }
  function drawList() {
    const rows = sortBy(st.cases, st.sort, LIST_SORT);
    $('#cl-rows').innerHTML = rows.slice(0, 500).map((c) => `<tr class="${st.selected.has(c.id) ? 'selected' : ''} crm-row" data-open="${c.id}">
      <td><input type="checkbox" data-sel="${c.id}" ${st.selected.has(c.id) ? 'checked' : ''}></td><td>${scorePill(c)}</td>
      <td><b>${esc(c.consumer_name)}</b><small>${esc(String(c.suppliers || '').split(',').slice(0, 2).join(', '))}${c.ao ? ' · ' + esc(c.ao) : ''}</small></td>
      <td>${stagePill(c.stage)}</td><td class="num">${rub(c.total)}<small>пени ${money(c.penalty)}</small></td><td>${c.age_days} дн.</td>
      <td>${claimCell(c)}</td><td>${c.next_task_date ? `<span class="${c.next_task_date < todayIso() ? 'crm-red' : ''}">${esc(fmtDay(c.next_task_date))}</span>` : '<span class="muted">—</span>'}${c.open_tasks ? `<small>задач: ${c.open_tasks}</small>` : ''}</td>
      <td>${c.assignee ? esc(c.assignee) : '<span class="muted">не назначен</span>'}</td></tr>`).join('') || '<tr><td colspan="9" class="empty-state">Дел не найдено. Загрузите реестр на вкладке «Импорт» или измените фильтры.</td></tr>';
    const total = st.cases.reduce((a, c) => a + c.total, 0);
    $('#cl-count').textContent = `Дел: ${st.cases.length} · на сумму ${rub(total)}${st.cases.length > 500 ? ' · показаны первые 500, уточните фильтры' : ''}`;
    initSort($('#crm-table'), st.sort, drawList);
    $$('[data-open]').forEach((tr) => (tr.onclick = (e) => { if (e.target.closest('input')) return; openCase(Number(tr.dataset.open)); }));
    $$('[data-sel]').forEach((cb) => (cb.onchange = () => { const id = Number(cb.dataset.sel); cb.checked ? st.selected.add(id) : st.selected.delete(id); drawBulk(); cb.closest('tr').classList.toggle('selected', cb.checked); }));
    $('#cl-all').onchange = (e) => { rows.slice(0, 500).forEach((c) => (e.target.checked ? st.selected.add(c.id) : st.selected.delete(c.id))); drawList(); };
    drawBulk();
  }
  function claimCell(c) {
    if (!c.claim_sent_at) return '<span class="muted">не направлялась</span>';
    const left = dayDiff(todayIso(), c.claim_expires_on);
    return `<span class="${left < 0 ? 'crm-red' : ''}">${left < 0 ? 'срок истёк' : 'ещё ' + left + ' дн.'}</span><small>${c.claim_delivered ? 'доставлена' : 'без подтв. доставки'}</small>`;
  }
  function drawBulk() {
    const n = st.selected.size, box = $('#crm-bulk');
    box.innerHTML = n ? `<div class="bulkbar"><b>Выбрано: ${n}</b><span class="grow"></span><button class="secondary" id="bk-assign">Назначить ответственного</button><button class="secondary" id="bk-clear">Снять выбор</button></div>` : '';
    if (!n) return;
    $('#bk-clear').onclick = () => { st.selected.clear(); drawList(); };
    $('#bk-assign').onclick = async () => { const a = await pickAssignee(`Назначить ответственного для дел: ${n}`); if (a === null) return; if (ok(await run(() => uc.crmAssign({ ids: [...st.selected], assignee: a }), 'Ответственный назначен'))) { st.selected.clear(); loadCrm(); } };
  }
  async function pickAssignee(title, cur = '') {
    const layer = await ask({ title, ok: 'Назначить', body: `<div class="field"><label>Ответственный (имя или логин; пусто — снять назначение)</label><input id="as-name" list="as-list" value="${esc(cur || me)}"><datalist id="as-list">${assignees.map((a) => `<option value="${esc(a)}">`).join('')}</datalist></div>` });
    if (!layer) return null;
    const v = layer.querySelector('#as-name').value.trim(); layer.remove(); return v;
  }
  async function exportList() {
    const rows = sortBy(st.cases, st.sort, LIST_SORT);
    const header = ['Приоритет', 'Должник', 'Стадия', 'Долг', 'Пени', 'Итого', 'Возраст, дн.', 'Поставщики', 'АО', 'Претензия направлена', 'Срок претензии до', 'Задач', 'Ответственный'];
    await run(() => uc.exportTable({ title: 'CRM — дела', header, rows: rows.map((c) => [c.score, c.consumer_name, stageTitle(c.stage), c.debt, c.penalty, c.total, c.age_days, c.suppliers, c.ao, c.claim_sent_at ? fmtDay(c.claim_sent_at.slice(0, 10)) : '', c.claim_expires_on ? fmtDay(c.claim_expires_on) : '', c.open_tasks, c.assignee]) }));
  }

  // ================= КАРТОЧКА ДЕЛА =================
  let caseTab = 'overview';
  async function openCase(id, tabId) {
    if (tabId) caseTab = tabId;
    const c = await run(() => uc.crmCase(id)); if (!c) return;
    if (!meta) { meta = await run(() => uc.crmMeta()); me = (await run(() => uc.crmMe())) || ''; }
    const closed = !!c.closed_at;
    const tabs = [['overview', 'Обзор'], ['timeline', 'Хронология', c.timeline.length], ['tasks', 'Задачи', c.tasks.filter((t) => t.status === 'open').length], ['pay', 'Обещания и рассрочка'], ['texts', 'Тексты обращений']];
    modal(c.consumer_name, `
      <div class="crm-head">
        <div>${closed ? `<span class="tag">Закрыто: ${esc(meta.closeReasons[c.close_reason] || c.close_reason)}</span>` : stagePill(c.stage)} ${closed ? '' : scorePill(c)}</div>
        <div class="crm-head-a"><span class="hint" style="margin:0">Ответственный: <b>${c.assignee ? esc(c.assignee) : 'не назначен'}</b></span>
          ${closed ? '<button class="primary small" id="cs-reopen">Открыть дело заново</button>' : '<button class="secondary small" id="cs-assign">Назначить</button><button class="secondary small" id="cs-360" title="Всё о должнике: договоры, динамика, претензии, письма, хронология">Карточка 360°</button><button class="secondary small" id="cs-claims">Претензии</button><button class="secondary small" id="cs-consumer">Потребитель</button><button class="danger small" id="cs-close">Закрыть дело</button>'}</div></div>
      <div class="main-tabs">${tabs.map(([k, t, n]) => `<button class="main-tab ${caseTab === k ? 'active' : ''}" data-cs="${k}">${t}${n ? `<b>${n}</b>` : ''}</button>`).join('')}</div>
      <div id="cs-body"></div>`, 'xwide');
    ui.onModalClose(() => { if ($('#crm-root') && !$('#view-crm').classList.contains('hidden')) renderTab(); refreshBadge(); });
    $$('[data-cs]').forEach((b) => (b.onclick = () => { caseTab = b.dataset.cs; openCase(id); }));
    const bodyFn = { overview: caseOverview, timeline: caseTimeline, tasks: caseTasks, pay: casePay, texts: caseTexts }[caseTab];
    bodyFn(c, closed, () => openCase(id));
    if ($('#cs-assign')) $('#cs-assign').onclick = async () => { const a = await pickAssignee('Ответственный по делу', c.assignee); if (a !== null && ok(await run(() => uc.crmAssign({ ids: [id], assignee: a }), 'Ответственный назначен'))) openCase(id); };
    if ($('#cs-close')) $('#cs-close').onclick = () => closeCaseFlow(c);
    if ($('#cs-reopen')) $('#cs-reopen').onclick = async () => { if (ok(await run(() => uc.crmReopen(id), 'Дело открыто заново'))) openCase(id); };
    if ($('#cs-consumer')) $('#cs-consumer').onclick = () => ui.openConsumer(c.consumer_id);
    if ($('#cs-360')) $('#cs-360').onclick = () => window.ucHub && window.ucHub.open('consumer', c.consumer_id);
    if ($('#cs-claims')) $('#cs-claims').onclick = () => { ui.closeModal(); ui.go('claims', { search: c.consumer_name }); };
  }

  async function closeCaseFlow(c) {
    const layer = await ask({ title: 'Закрыть дело', text: 'Открытые задачи будут отменены. Дело останется в архиве, а при появлении нового долга откроется новое.', ok: 'Закрыть дело', danger: true,
      body: `<div class="field"><label>Причина</label><select id="cc-reason">${Object.entries(meta.closeReasons).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div><div class="field" style="margin-top:8px"><label>Комментарий (обязателен для «Списано» и «Иная причина»)</label><textarea id="cc-note" rows="3"></textarea></div>` });
    if (!layer) return;
    const reason = layer.querySelector('#cc-reason').value, note = layer.querySelector('#cc-note').value;
    if (ok(await run(() => uc.crmClose({ id: c.id, reason, note }), 'Дело закрыто'))) { layer.remove(); openCase(c.id); } 
  }

  // ---- вкладка «Обзор» ----
  function caseOverview(c, closed, refresh) {
    const lim = c.limitation;
    const limTxt = !lim.known ? '—' : lim.status === 'expired' ? 'истекла' : `до ${fmtDay(lim.expiresOn)}`;
    const na = c.next_action;
    $('#cs-body').innerHTML = `
      <div class="kpis"><div class="kpi"><b>${rub(c.total)}</b><span>долг + пени</span></div><div class="kpi"><b>${rub(c.debt)}</b><span>основной долг</span></div><div class="kpi"><b>${rub(c.penalty)}</b><span>пени</span></div>
        <div class="kpi"><b>${c.age_days} дн.</b><span>возраст долга${c.oldest_period ? ' (с ' + esc(fmtDay(c.oldest_period)) + ')' : ''}</span></div>
        <div class="kpi"><b class="${lim.status === 'ok' || !lim.known ? '' : 'crm-red'}">${esc(limTxt)}</b><span>исковая давность (оценка)</span></div></div>
      ${closed ? '' : `<div class="alertbox info" style="display:flex;gap:12px;align-items:center"><div style="flex:1"><b>Рекомендуемый шаг: ${esc(na.title)}</b><br><small>${esc(na.why)} · срок ${esc(fmtDay(na.dueDate))}</small></div><button class="primary small" id="cs-na">Создать задачу</button></div>
      <h4>Стадия</h4><div class="crm-stages">${meta.stages.map((s) => `<button class="crm-stage-btn s-${s.id} ${c.stage === s.id ? 'on' : ''}" data-stg="${s.id}" title="${esc(s.hint)}">${esc(s.title)}</button>`).join('')}</div>`}
      <div class="crm-cols" style="margin-top:6px"><div>
        <h4>Почему такой приоритет</h4>${c.factors.length ? `<ul class="crm-factors">${c.factors.map((f) => `<li class="${esc(f.tone)}"><b>${f.points > 0 ? '+' : ''}${f.points}</b>${esc(f.label)}</li>`).join('')}</ul>` : '<p class="hint">Долга нет — приоритет не рассчитывается.</p>'}
        <h4>Готовность к передаче юристам</h4><ul class="crm-check">${c.readiness.items.map((i) => `<li class="${i.ok ? 'ok' : i.required ? 'bad' : 'warn'}"><span>${i.ok ? '✓' : i.required ? '✕' : '!'}</span>${esc(i.label)}${!i.ok && i.hint ? `<small>${esc(i.hint)}</small>` : ''}</li>`).join('')}</ul>
      </div><div>
        <h4>Контакты</h4><p style="font-size:12px;line-height:1.7;margin:0 0 6px">Email: <b>${c.email ? esc(c.email) : '<span class="tag warn">нет</span>'}</b><br>Телефон: <b>${c.phone ? esc(c.phone) : '<span class="tag warn">нет</span>'}</b>${c.inn ? `<br>ИНН: <b>${esc(c.inn)}</b>` : ''}</p>
        <h4>Договоры</h4><div class="scroll-x" style="max-height:170px"><table><thead><tr><th>Поставщик</th><th>Договор / КП</th><th class="num">Долг</th><th class="num">Пени</th></tr></thead><tbody>${c.contracts.map((k) => `<tr><td>${esc(k.supplier)}</td><td>${esc(k.contract_number || '—')} / ${esc(k.kp_number || '—')}<small>${esc(k.premises_address)}</small></td><td class="num">${money(k.debt)}</td><td class="num">${money(k.penalty)}</td></tr>`).join('')}</tbody></table></div>
        <h4>Направленные претензии</h4><div class="scroll-x" style="max-height:150px"><table><thead><tr><th>Дата</th><th>№</th><th class="num">Сумма</th><th>Статус</th></tr></thead><tbody>${c.claims.map((s) => `<tr><td>${esc(fmtDate(s.sent_at))}</td><td>${esc(s.claim_ref || '')}<small>${esc(s.recipient)}</small></td><td class="num">${money(s.total)}</td><td>${esc({ sent: 'Отправлено', queued: 'В «Исходящих»', delivered: 'Доставлено', failed: 'Не доставлено' }[s.status] || s.status)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty-state" style="padding:14px">Претензии не направлялись. Создайте её на вкладке «Претензии».</td></tr>'}</tbody></table></div>
      </div></div>`;
    if (closed) return;
    $('#cs-na').onclick = async () => { if (ok(await run(() => uc.crmTaskAdd({ caseId: c.id, title: na.title, due_date: na.dueDate, kind: na.kind }), 'Задача создана'))) { caseTab = 'tasks'; refresh(); } };
    $$('[data-stg]').forEach((b) => (b.onclick = async () => { if (b.dataset.stg !== c.stage && await moveStage(c.id, b.dataset.stg)) refresh(); }));
  }

  // ---- вкладка «Хронология» ----
  function caseTimeline(c, closed, refresh) {
    const form = closed ? '' : `<div class="panel" style="margin-bottom:12px"><h3>Записать взаимодействие</h3>
      <div class="form-grid" style="margin-top:10px"><div class="field"><label>Вид</label><select id="ac-kind">${meta.userKinds.map((k) => `<option value="${k}">${esc(meta.activityKinds[k])}</option>`).join('')}</select></div>
        <div class="field" id="ac-out-w"><label>Результат звонка</label><select id="ac-out"><option value="">—</option>${Object.entries(meta.callOutcomes).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div>
        <div class="field full"><label>Что обсудили / что сделали</label><textarea id="ac-text" rows="3" placeholder="Например: созвонились, должник сообщил, что оплатит после получения зарплаты…"></textarea></div>
        <div class="field full"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="ac-pr"> Должник пообещал оплатить</label></div>
        <div class="field hidden" id="ac-pr-d"><label>Дата оплаты</label><input type="date" id="ac-date" value="${addDays(todayIso(), 7)}"></div><div class="field hidden" id="ac-pr-a"><label>Сумма, ₽ (необязательно)</label><input type="number" id="ac-amount" min="0" step="0.01"></div></div>
      <div class="modal-actions"><button class="primary" id="ac-save">Записать</button></div></div>`;
    $('#cs-body').innerHTML = form + `<div class="crm-timeline">${c.timeline.map((t) => `<div class="crm-tl k-${esc(t.kind)}"><div class="crm-tl-h"><span class="crm-kind k-${esc(t.kind)}">${esc(meta.activityKinds[t.kind] || t.kind)}</span>${t.outcome ? `<span class="tag">${esc(meta.callOutcomes[t.outcome] || t.outcome)}</span>` : ''}${t.amount > 0 && t.kind === 'payment' ? `<span class="tag ok">+${rub(t.amount)}</span>` : ''}<span class="grow"></span><small>${esc(fmtDate(t.created_at))}${t.author ? ' · ' + esc(t.author) : ''}${t.legacy ? ' · из карточки потребителя' : ''}</small></div>${t.text ? `<div class="crm-tl-t">${esc(t.text)}</div>` : ''}</div>`).join('') || '<p class="hint">Записей пока нет.</p>'}</div>`;
    if (closed) return;
    const sync = () => { $('#ac-out-w').classList.toggle('hidden', $('#ac-kind').value !== 'call'); const p = $('#ac-pr').checked; $('#ac-pr-d').classList.toggle('hidden', !p); $('#ac-pr-a').classList.toggle('hidden', !p); };
    $('#ac-kind').onchange = sync; $('#ac-pr').onchange = sync; sync();
    $('#ac-save').onclick = async () => {
      const kind = $('#ac-kind').value, outcome = kind === 'call' ? $('#ac-out').value : '', text = $('#ac-text').value;
      if (!ok(await run(() => uc.crmActivity({ caseId: c.id, kind, outcome, text })))) return;
      if ($('#ac-pr').checked) { if (!ok(await run(() => uc.crmPromiseAdd({ caseId: c.id, promised_date: $('#ac-date').value, amount: $('#ac-amount').value, note: '' })))) return refresh(); }
      toast('Записано'); refresh();
    };
  }

  // ---- вкладка «Задачи» ----
  function caseTasks(c, closed, refresh) {
    const open = c.tasks.filter((t) => t.status === 'open'), done = c.tasks.filter((t) => t.status !== 'open');
    const row = (t) => `<tr class="${t.status !== 'open' ? 'crm-done' : ''}"><td style="width:44px">${t.status === 'open' && !closed ? `<button class="secondary small" data-tdone="${t.id}">✓</button>` : ''}</td><td><b>${esc(t.title)}</b><small>${esc(meta.taskKinds[t.kind] || t.kind)}${t.auto_key ? ' · создана автоматически' : ''}${t.status === 'done' ? ' · выполнена ' + esc(fmtDate(t.done_at)) : t.status === 'cancelled' ? ' · отменена' : ''}</small></td><td class="${t.status === 'open' && t.due_date < todayIso() ? 'crm-red' : ''}">${esc(fmtDay(t.due_date))}</td><td class="row-actions">${t.status === 'open' && !closed ? `<button class="secondary small" data-tshift="${t.id}:1">+1 дн.</button><button class="secondary small" data-tshift="${t.id}:7">+7 дн.</button><button class="secondary small" data-tcancel="${t.id}">Отмена</button>` : ''}</td></tr>`;
    $('#cs-body').innerHTML = `${closed ? '' : `<div class="panel" style="margin-bottom:12px"><h3>Новая задача</h3><div class="form-grid" style="margin-top:10px"><div class="field full"><label>Что сделать</label><input id="tk-title" placeholder="Например: позвонить после 18:00"></div><div class="field"><label>Срок</label><input type="date" id="tk-due" value="${todayIso()}"></div><div class="field"><label>Тип</label><select id="tk-kind">${Object.entries(meta.taskKinds).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div></div><div class="modal-actions"><button class="primary" id="tk-add">Добавить задачу</button></div></div>`}
      <div class="table-wrap"><table><tbody>${open.map(row).join('') || '<tr><td colspan="4" class="empty-state" style="padding:18px">Открытых задач нет</td></tr>'}${done.length ? `<tr><td colspan="4" class="hint" style="padding:8px 12px">Выполненные и отменённые</td></tr>${done.map(row).join('')}` : ''}</tbody></table></div>`;
    if (!closed) $('#tk-add').onclick = async () => { if (ok(await run(() => uc.crmTaskAdd({ caseId: c.id, title: $('#tk-title').value, due_date: $('#tk-due').value, kind: $('#tk-kind').value }), 'Задача добавлена'))) refresh(); };
    bindTaskButtons(refresh);
    $$('[data-tcancel]').forEach((b) => (b.onclick = async () => { if (ok(await run(() => uc.crmTaskUpdate({ id: Number(b.dataset.tcancel), status: 'cancelled' })))) refresh(); }));
  }

  // ---- вкладка «Обещания и рассрочка» ----
  const PR_STATUS = { pending: ['Ожидается', ''], kept: ['Выполнено', 'ok'], broken: ['Нарушено', 'err'], cancelled: ['Отменено', ''] };
  const PL_STATUS = { active: ['Действует', 'ok'], completed: ['Выполнен', 'ok'], broken: ['Нарушен', 'err'], cancelled: ['Отменён', ''] };
  const IT_STATUS = { pending: ['Ожидается', ''], paid: ['Оплачено', 'ok'], overdue: ['Просрочено', 'err'] };
  function casePay(c, closed, refresh) {
    const hasActive = c.plans.some((p) => p.status === 'active');
    $('#cs-body').innerHTML = `<div class="crm-cols"><div>
      <h4 style="margin-top:0">Обещания оплаты</h4>${closed ? '' : `<div class="form-grid"><div class="field"><label>Дата оплаты</label><input type="date" id="pr-date" value="${addDays(todayIso(), 7)}"></div><div class="field"><label>Сумма, ₽</label><input type="number" id="pr-amount" min="0" step="0.01"></div></div><div class="modal-actions" style="margin-top:8px"><button class="primary small" id="pr-add">Зафиксировать обещание</button></div>`}
      <div class="table-wrap" style="margin-top:10px"><table><tbody>${c.promises.map((p) => `<tr><td>${esc(fmtDay(p.promised_date))}${p.amount > 0 ? `<small>${rub(p.amount)}</small>` : ''}</td><td><span class="tag ${PR_STATUS[p.status][1]}">${PR_STATUS[p.status][0]}</span></td><td class="row-actions">${p.status === 'pending' && !closed ? `<button class="secondary small" data-pr="${p.id}:kept">Выполнено</button><button class="secondary small" data-pr="${p.id}:broken">Нарушено</button><button class="secondary small" data-pr="${p.id}:cancelled">Отмена</button>` : ''}</td></tr>`).join('') || '<tr><td class="empty-state" style="padding:18px">Обещаний нет</td></tr>'}</tbody></table></div>
      <p class="hint">Оплата, поступившая по реестру, закрывает ближайшее обещание автоматически; не выполненное в срок помечается «Нарушено» и создаёт задачу.</p>
    </div><div>
      <h4 style="margin-top:0">Рассрочка (график платежей)</h4>${closed ? '' : hasActive ? '<div class="alertbox info">Действует график. Чтобы создать новый, отмените текущий.</div>' : `<div class="form-grid"><div class="field"><label>Сумма, ₽ (по умолчанию — весь долг)</label><input type="number" id="pl-total" min="0" step="0.01" value="${c.total}"></div><div class="field"><label>Платежей (1–36)</label><input type="number" id="pl-count" min="1" max="36" value="6"></div><div class="field"><label>Первый платёж</label><input type="date" id="pl-first" value="${addDays(todayIso(), 14)}"></div><div class="field"><label>Периодичность</label><select id="pl-step"><option value="m">Ежемесячно</option><option value="14">Каждые 14 дней</option><option value="7">Еженедельно</option></select></div></div><div class="modal-actions" style="margin-top:8px"><button class="primary small" id="pl-add">Создать график</button></div>`}
      ${c.plans.map((p) => `<div class="panel" style="margin-top:10px;padding:12px"><div style="display:flex;gap:8px;align-items:center"><b>${rub(p.total)}</b><span class="tag ${PL_STATUS[p.status][1]}">${PL_STATUS[p.status][0]}</span><span class="grow" style="flex:1"></span>${p.status === 'active' && !closed ? `<button class="danger small" data-plc="${p.id}">Отменить график</button>` : ''}</div>
        <div class="table-wrap" style="margin-top:8px"><table><tbody>${p.items.map((i) => `<tr><td>${esc(fmtDay(i.due_date))}</td><td class="num">${rub(i.amount)}${i.paid_amount > 0 && i.status !== 'paid' ? `<small>оплачено ${money(i.paid_amount)}</small>` : ''}</td><td><span class="tag ${IT_STATUS[i.status][1]}">${IT_STATUS[i.status][0]}</span></td><td class="row-actions">${p.status === 'active' && i.status !== 'paid' && !closed ? `<button class="secondary small" data-plp="${i.id}">Отметить оплаченным</button>` : ''}</td></tr>`).join('')}</tbody></table></div></div>`).join('')}
      <p class="hint">Графики не заменяют письменное соглашение: оформите его по правилам организации. Платежи по реестру распределяются по графику автоматически.</p>
    </div></div>`;
    if (!closed) {
      if ($('#pr-add')) $('#pr-add').onclick = async () => { if (ok(await run(() => uc.crmPromiseAdd({ caseId: c.id, promised_date: $('#pr-date').value, amount: $('#pr-amount').value }), 'Обещание зафиксировано'))) refresh(); };
      if ($('#pl-add')) $('#pl-add').onclick = async () => {
        const step = $('#pl-step').value;
        if (ok(await run(() => uc.crmPlanCreate({ caseId: c.id, total: $('#pl-total').value, count: $('#pl-count').value, firstDate: $('#pl-first').value, monthly: step === 'm', stepDays: step === 'm' ? 30 : Number(step) }), 'График создан'))) refresh();
      };
    }
    $$('[data-pr]').forEach((b) => (b.onclick = async () => { const [id, s] = b.dataset.pr.split(':'); if (ok(await run(() => uc.crmPromiseSet({ id: Number(id), status: s })))) refresh(); }));
    $$('[data-plc]').forEach((b) => (b.onclick = async () => { if (await confirmBox({ text: 'Отменить график рассрочки?', ok: 'Отменить график', danger: true }) && ok(await run(() => uc.crmPlanCancel(Number(b.dataset.plc)), 'График отменён'))) refresh(); }));
    $$('[data-plp]').forEach((b) => (b.onclick = async () => { if (ok(await run(() => uc.crmPlanPay(Number(b.dataset.plp)), 'Платёж отмечен'))) refresh(); }));
  }

  // ---- вкладка «Тексты обращений» ----
  async function caseTexts(c, closed, refresh) {
    const kinds = Object.entries(meta.messageKinds);
    const texts = {};
    for (const [k] of kinds) texts[k] = (await run(() => uc.crmMessage({ caseId: c.id, kind: k }))) || '';
    $('#cs-body').innerHTML = `<p class="hint" style="margin:0 0 10px">Готовые нейтральные тексты с подстановкой данных дела. Отредактируйте при необходимости, скопируйте и отправьте своим каналом, затем запишите в хронологию. Не добавляйте угроз и формулировок, не утверждённых организацией.</p>
      ${kinds.map(([k, title]) => `<div class="panel" style="margin-bottom:12px"><h3>${esc(title)}</h3><textarea class="cm-area" id="tx-${k}" rows="${k === 'sms' ? 4 : 9}" style="margin-top:8px">${esc(texts[k])}</textarea>
        <div class="modal-actions"><button class="secondary small" data-copy="${k}">Копировать</button>${closed ? '' : `<button class="primary small" data-log="${k}">${k === 'call' ? 'Записать звонок' : k === 'sms' ? 'Записать: SMS отправлено' : 'Записать: письмо отправлено'}</button>`}</div></div>`).join('')}`;
    $$('[data-copy]').forEach((b) => (b.onclick = async () => { try { await navigator.clipboard.writeText($('#tx-' + b.dataset.copy).value); toast('Скопировано'); } catch { toast('Не удалось скопировать — выделите текст вручную'); } }));
    $$('[data-log]').forEach((b) => (b.onclick = async () => { const k = b.dataset.log; if (ok(await run(() => uc.crmActivity({ caseId: c.id, kind: k, text: $('#tx-' + k).value }), 'Записано в хронологию'))) { caseTab = 'timeline'; refresh(); } }));
  }

  // ================= ПАРАМЕТРЫ =================
  async function settingsForm() {
    const cfg = await run(() => uc.crmCfg()); if (!cfg) return;
    const num = (k, label, hint) => `<div class="field"><label>${label}</label><input type="number" min="0" max="3650" id="cfg-${k}" value="${cfg[k]}"><small>${hint}</small></div>`;
    const layer = await ask({ title: 'Параметры CRM', ok: 'Сохранить', body: `<div class="alertbox warn">Сроки и пороги влияют на подсказки и приоритеты. Значения по умолчанию — ориентир; утвердите их с юристом организации.</div>
      <div class="form-grid">${num('claim_days', 'Срок ожидания после претензии, дн.', 'после него дело требует решения')}${num('limit_years', 'Срок исковой давности, лет', 'общий срок — 3 года')}${num('limit_warn_days', 'Предупреждать о давности за, дн.', '')}${num('no_contact_days', '«Давно не было контакта», дн.', '')}${num('plan_grace_days', 'Допустимая просрочка платежа по графику, дн.', 'после — график «нарушен»')}
      <div class="field full"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="cfg-auto_open" ${cfg.auto_open ? 'checked' : ''}> Автоматически открывать дела по должникам при загрузке реестра</label></div></div>` });
    if (!layer) return;
    const v = { auto_open: layer.querySelector('#cfg-auto_open').checked };
    for (const k of ['claim_days', 'limit_years', 'limit_warn_days', 'no_contact_days', 'plan_grace_days']) v[k] = layer.querySelector('#cfg-' + k).value;
    if (ok(await run(() => uc.crmCfgSave(v), 'Параметры сохранены'))) { layer.remove(); loadCrm(); }
  }

  // ---------- публичный интерфейс ----------
  window.ucCrm = {
    openCase,
    async openCaseById(id) { if (!meta) { meta = await run(() => uc.crmMeta()); me = (await run(() => uc.crmMe())) || ''; } caseTab = 'overview'; openCase(id); },
    async openForConsumer(consumerId) {
      const id = await run(() => uc.crmOpen({ consumerId }));
      if (ok(id)) { if (!meta) { meta = await run(() => uc.crmMeta()); me = (await run(() => uc.crmMe())) || ''; } caseTab = 'overview'; openCase(id); }
    },
  };
  ui.registerView('crm', 'CRM — дела', loadCrm);
  refreshBadge();
  setInterval(refreshBadge, 5 * 60 * 1000);
})();
