// Связи между модулями (v1.7.0): сквозные ссылки, карточка должника 360°, карточка поставщика 360°, глобальный поиск (Ctrl+K).
// Подключается после app.js и crm.js, использует их утилиты через window.ucUi.
(() => {
  'use strict';
  const ui = window.ucUi, uc = window.uc;
  const { $, $$, esc, money, fmtDate, run, toast, modal, closeModal, go } = ui;

  const CLAIM_STATE = { none: 'Претензии нет', draft: 'Не подтверждена', ready: 'Подтверждена, не отправлена', sent: 'Направлена', delivered: 'Доставлена', bounced: 'Не доставлена' };
  const CLAIM_CLS = { none: '', draft: 'warn', ready: 'warn', sent: 'ok', delivered: 'ok', bounced: 'err' };
  const TREND = { new: 'новый должник', grew: 'вырос', fell: 'снизился', same: 'без изменений', na: 'нет сравнения' };
  const LIM = { ok: 'в норме', warn: 'близко к границе', expired: 'вероятно истекла', unknown: 'нет периодов' };
  const SEND = { sent: 'Отправлено', queued: 'В «Исходящих»', delivered: 'Доставлено', failed: 'Не доставлено' };
  const CLAIM_STATUS = { draft: 'Черновик', generated: 'Документ создан', previewed: 'Просмотрена', approved: 'Подтверждена', sent: 'Отправлена' };
  const LEVEL = { high: 'высокий', medium: 'средний', low: 'низкий' };
  const SEV = { high: 'Срочно', med: 'Важно', low: 'Можно позже' };
  const rub = (n) => money(n) + ' ₽';
  const pct = (x, d = 0) => (x === null || x === undefined ? '—' : (x * 100).toFixed(d).replace('.', ',') + ' %');
  const dsigned = (n) => (n === null || n === undefined ? '—' : `<span class="${n > 0 ? 'up' : n < 0 ? 'down' : ''}">${ui.signed(n)} ₽</span>`);
  const kpi = (label, value, sub = '', cls = '') => `<div class="an-kpi ${cls}"><span>${label}</span><b>${value}</b><small>${sub || '&nbsp;'}</small></div>`;

  // ---------- «хлебная» навигация внутри карточек ----------
  let current = null; const stack = [];
  const modalAlive = () => !$('#modal').classList.contains('hidden');
  function remember(next) {
    if (current && modalAlive() && $('#modal-title').textContent === current.title && !(current.type === next.type && current.id === next.id)) stack.push(current);
    if (!modalAlive()) stack.length = 0;
  }
  const backBtn = () => (stack.length ? `<button type="button" class="secondary small" id="hub-back">‹ Назад: ${esc(stack[stack.length - 1].title)}</button>` : '');
  function bindBack() {
    const b = $('#hub-back'); if (!b) return;
    b.onclick = () => { const p = stack.pop(); if (p) open(p.type, p.id, { keepStack: true }); };
  }

  // ---------- открыть сущность из любого места ----------
  async function open(type, id, opts = {}) {
    id = Number(id);
    if (!id) return;
    if (type === 'consumer') return showConsumer(id, opts);
    if (type === 'supplier') return showSupplier(id, opts);
    if (type === 'claim') { current = null; return ui.claimPreview(id); }
    if (type === 'case') { closeModal(); return go('crm', { caseId: id }); }
    if (type === 'batch') { closeModal(); return go('studio', { tab: 'flow', toBatch: id }); }
  }
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a.xlink');
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    open(a.dataset.x, Number(a.dataset.id));
  }, true);

  // ---------- карточка должника 360° ----------
  async function showConsumer(id) {
    const p = await run(() => uc.linkConsumer(id)); if (!p) return;
    const c = p.consumer, a = p.analytics, crm = p.crm;
    const title = c.full_name;
    remember({ type: 'consumer', id, title });
    current = { type: 'consumer', id, title };
    const lim = a.limitation;
    const head = `<div class="h360-top">${backBtn()}<span class="grow"></span>
      <button class="secondary small" id="h-edit">Изменить карточку</button>
      <button class="secondary small" id="h-crm">${crm ? 'Дело в CRM' : 'Открыть дело в CRM'}</button>
      <button class="secondary small" id="h-claims">Претензии</button>
      <button class="secondary small" id="h-mail">Письма</button>
      <button class="secondary small" id="h-an">Динамика по выгрузкам</button></div>
      <div class="h360-badges"><span class="tag ${CLAIM_CLS[a.claimState]}">${esc(CLAIM_STATE[a.claimState])}</span>
        ${crm ? `<span class="crm-stage s-${esc(crm.stage)}">${esc(crm.stage_title)}</span>` : '<span class="tag">нет дела в CRM</span>'}
        ${crm && !crm.closed ? `<span class="crm-score ${esc(crm.level)}" title="Приоритет взыскания">${crm.score}</span>` : ''}
        ${a.cls ? `<span class="tag ${a.cls === 'A' ? 'err' : a.cls === 'B' ? 'warn' : ''}" title="ABC-анализ: A — должники, дающие 80 % долга">класс ${a.cls}</span>` : ''}
        ${c.email ? `<span class="muted">${esc(p.emails.join('; '))}</span>` : '<span class="tag warn">Нет Email</span>'}${c.inn ? `<span class="muted">ИНН ${esc(c.inn)}</span>` : ''}${c.phone ? `<span class="muted">${esc(c.phone)}</span>` : ''}</div>`;
    const kpis = `<div class="an-kpis">
      ${kpi('Долг + пени', rub(p.total), `договоров: ${p.contracts.length}`)}
      ${kpi('Место среди должников', a.rank ? `№ ${a.rank} из ${a.of}` : '—', a.rank ? `доля ${pct(a.share, 1)} всего долга` : 'долга нет')}
      ${kpi('Возраст долга', `${a.ageDays} дн.`, `давность: ${esc(LIM[lim] || lim)}`, lim === 'warn' || lim === 'expired' ? 'warnk' : '')}
      ${kpi('С прошлой выгрузки', dsigned(a.delta), esc(TREND[a.trend] || ''))}</div>`;
    const acts = p.actions.length ? `<div class="panel h360-acts"><h4 style="margin:0 0 8px">Что делать</h4>${p.actions.map((x, i) => `<div class="h-act"><span class="sev ${x.severity}" title="${SEV[x.severity]}"></span><span class="grow">${esc(x.text)}</span>${x.go ? `<button class="primary small" data-act="${i}">Перейти →</button>` : ''}</div>`).join('')}</div>` : '';
    const tabs = [['contracts', `Договоры ${p.contracts.length}`], ['trend', 'Динамика'], ['claims', `Претензии и письма ${p.claims.length}`], ['crm', 'CRM'], ['timeline', `Хронология ${p.timeline.length}`]];
    modal(title, `${head}${kpis}${acts}<div class="main-tabs" id="h-tabs">${tabs.map(([k, t], i) => `<button type="button" class="main-tab ${i ? '' : 'active'}" data-ht="${k}">${t}</button>`).join('')}</div><div id="h-body"></div>`, 'xwide');
    ui.onModalClose(() => { current = null; stack.length = 0; });
    bindBack();

    const tab = {
      contracts: () => p.contracts.length ? `<div class="table-wrap"><table><thead><tr><th>Поставщик</th><th>Договор / КП</th><th>Адрес</th><th class="num">Долг</th><th class="num">Пени</th><th class="num">Итого</th></tr></thead><tbody>${p.contracts.map((k) => `<tr><td>${ui.xl('supplier', k.supplier_id, k.supplier)}<small>${esc(k.ao || 'Без АО')}</small></td><td>${esc(k.contract_number || '—')} / ${esc(k.kp_number || '—')}</td><td>${esc(k.premises_address || '')}</td><td class="num">${money(k.debt)}</td><td class="num">${money(k.penalty)}</td><td class="num"><b>${money(k.total)}</b></td></tr>${k.lines.length ? `<tr><td colspan="6" style="padding:0 16px 10px;border-top:0"><details><summary class="hint" style="margin:0;cursor:pointer">Услуги и периоды (${k.lines.length})</summary><table class="mini-lines"><tbody>${k.lines.map((l) => `<tr><td>${esc(l.period)}</td><td>${esc(l.service_name)}</td><td class="num">${money(l.debt)}</td><td class="num">${money(l.penalty)}</td></tr>`).join('')}</tbody></table></details></td></tr>` : ''}`).join('')}</tbody></table></div>` : '<div class="hint">Договоров нет</div>',
      trend: () => p.series.length >= 2
        ? `<div class="panel">${ui.lineChart(p.series.map((s) => String(s.imported_at).slice(0, 10)), [{ name: 'Долг + пени', color: '#B91827', values: p.series.map((s) => s.total) }, { name: 'Основной долг', color: '#8c8c8c', values: p.series.map((s) => s.debt) }])}</div><div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Выгрузка</th><th class="num">Долг</th><th class="num">Пени</th><th class="num">Итого</th><th class="num">Δ</th></tr></thead><tbody>${p.series.map((s, i) => `<tr><td>${ui.xl('batch', s.batch_id, fmtDate(s.imported_at))}<small>${esc(s.file_name)}</small></td><td class="num">${money(s.debt)}</td><td class="num">${money(s.penalty)}</td><td class="num">${money(s.total)}</td><td class="num">${i ? ui.dcell(Math.round((s.total - p.series[i - 1].total) * 100) / 100) : '—'}</td></tr>`).join('')}</tbody></table></div>`
        : '<div class="hint">История появится после второй загрузки реестра: для сравнения нужно минимум две выгрузки.</div>',
      claims: () => `<h4 style="margin-top:0">Претензии</h4>${p.claims.length ? `<div class="table-wrap"><table><thead><tr><th>№</th><th>Поставщик / договор</th><th class="num">Сумма</th><th>Статус</th><th>Отправлена</th></tr></thead><tbody>${p.claims.map((k) => `<tr><td>${ui.xl('claim', k.id, k.claim_ref || k.id)}</td><td>${ui.xl('supplier', k.supplier_id, k.supplier)}<small>${esc(k.contract_number || '—')} / ${esc(k.kp_number || '—')}</small></td><td class="num">${money(k.total)}</td><td><span class="pill-status ${esc(k.status)}">${esc(CLAIM_STATUS[k.status] || k.status)}</span></td><td>${k.sent_at ? esc(fmtDate(k.sent_at)) : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="hint">Претензий нет. Создайте их в разделе «Претензии».</div>'}
        <h4>Письма (Outlook)</h4>${p.sends.length ? `<div class="table-wrap"><table><thead><tr><th>Дата</th><th>Получатель</th><th>Претензия</th><th>Статус</th></tr></thead><tbody>${p.sends.map((s) => `<tr><td>${esc(fmtDate(s.sent_at))}</td><td>${esc(s.recipient)}<small>${s.sender ? 'с ' + esc(s.sender) : ''}</small></td><td>${ui.xl('claim', s.claim_id, s.claim_ref || s.claim_id)}</td><td>${esc(SEND[s.send_status] || s.send_status)}${s.error ? `<small>${esc(s.error)}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>` : '<div class="hint">Писем не отправлялось.</div>'}`,
      crm: () => !crm ? '<div class="hint">Дела в CRM нет. Нажмите «Открыть дело в CRM» — появятся ответственный, задачи, контроль срока претензии и обещаний.</div>'
        : `<div class="an-kpis">${kpi('Стадия', esc(crm.stage_title), crm.closed ? 'дело закрыто' : '')}${kpi('Ответственный', crm.assignee ? esc(crm.assignee) : 'не назначен')}${kpi('Приоритет', `${crm.score} · ${esc(LEVEL[crm.level] || '')}`, 'из 100')}${kpi('Следующий шаг', crm.next_action ? esc(crm.next_action.title) : '—', crm.next_action ? esc(crm.next_action.why) : '')}</div>
          ${crm.factors && crm.factors.length ? `<h4>Из чего складывается приоритет</h4><div class="checklist">${crm.factors.map((f) => `<span class="tag">${esc(f.label || f.title || f.text || '')}${f.points !== undefined ? ' · ' + f.points : ''}</span>`).join('')}</div>` : ''}
          <h4>Открытые задачи</h4>${crm.open_tasks.length ? `<div class="table-wrap"><table><tbody>${crm.open_tasks.map((t) => `<tr><td><b>${esc(t.title)}</b></td><td>${esc(String(t.due_date).split('-').reverse().join('.'))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="hint">Открытых задач нет</div>'}
          <div class="modal-actions" style="justify-content:flex-start"><button class="primary" id="h-crm2">Открыть дело →</button></div>`,
      timeline: () => `<div class="h-tl">${p.timeline.map((t) => `<div class="h-tl-row"><span class="ic m-${esc(t.module)}">${t.icon}</span><div class="grow"><b>${t.ref ? ui.xl(t.ref.type, t.ref.id, t.title) : esc(t.title)}</b>${t.amount ? ` <span class="tag ok">${rub(t.amount)}</span>` : ''}<small>${esc(t.detail || '')}</small></div><span class="muted">${esc(fmtDate(t.at))}</span></div>`).join('') || '<div class="hint">Событий нет</div>'}</div>`,
    };
    const show = (k) => {
      $$('[data-ht]').forEach((b) => b.classList.toggle('active', b.dataset.ht === k));
      $('#h-body').innerHTML = tab[k]();
      const b2 = $('#h-crm2'); if (b2) b2.onclick = openCrm;
    };
    $$('[data-ht]').forEach((b) => (b.onclick = () => show(b.dataset.ht)));
    show('contracts');

    const openCrm = async () => { closeModal(); if (crm) window.ucCrm.openCaseById(crm.id); else window.ucCrm.openForConsumer(id); };
    $('#h-crm').onclick = openCrm;
    $('#h-edit').onclick = () => { closeModal(); ui.consumerFormById(id); };
    $('#h-claims').onclick = () => { closeModal(); go('claims', { search: c.full_name, tab: a.claimState === 'sent' || a.claimState === 'delivered' ? 'sent' : 'work' }); };
    $('#h-mail').onclick = () => { closeModal(); go('mail', { search: c.full_name }); };
    $('#h-an').onclick = () => { closeModal(); go('analytics', { tab: 'compare', search: c.full_name }); };
    $$('[data-act]').forEach((b) => (b.onclick = () => {
      const g = p.actions[Number(b.dataset.act)].go;
      if (g.type === 'consumer-edit') { closeModal(); ui.consumerFormById(id); }
      else if (g.type === 'case' || g.type === 'case-open') openCrm();
      else { closeModal(); go(g.view, g.ctx || {}); }
    }));
  }

  // ---------- карточка поставщика 360° ----------
  async function showSupplier(id) {
    const p = await run(() => uc.linkSupplier(id)); if (!p) return;
    const s = p.supplier, k = p.kpi;
    const title = s.name;
    remember({ type: 'supplier', id, title }); current = { type: 'supplier', id, title };
    modal(title, `<div class="h360-top">${backBtn()}<span class="grow"></span>
        <button class="secondary small" id="s-edit">Изменить карточку</button><button class="secondary small" id="s-cons">Потребители</button><button class="secondary small" id="s-claims">Претензии</button><button class="secondary small" id="s-crm">Дела CRM</button><button class="primary small" id="s-an">Аналитика поставщика</button></div>
      <div class="h360-badges"><span class="tag">${esc(s.ao || 'Без АО')}</span>${s.inn ? `<span class="muted">ИНН ${esc(s.inn)}${s.kpp ? ' / КПП ' + esc(s.kpp) : ''}</span>` : ''}${s.districts.length ? `<span class="muted">районы: ${esc(s.districts.join(', '))}</span>` : ''}
        <span class="muted">отправка с: ${s.outlook_account ? esc(s.outlook_account) : 'почта Outlook по умолчанию'}</span></div>
      <div class="an-kpis">${kpi('Долг + пени', rub(k.total), `долг ${money(k.debt)} · пени ${money(k.penalty)}`)}${kpi('Должников', k.debtors, `договоров: ${k.contracts}`)}${kpi('Охват претензиями', pct(k.coverage), 'доля суммы с направленной претензией')}${kpi('Эффект претензий', k.recoveryRate === null ? '—' : pct(k.recoveryRate, 1), `за 30 дн., направлено: ${k.claimsSent}`)}</div>
      <div class="an-cols"><div class="panel"><h4 style="margin:0 0 8px">Бланк претензии</h4>${p.template ? `<b>${esc(p.template.name)}</b> <span class="tag">${p.template.own ? 'свой бланк' : 'по умолчанию'}</span>` : '<span class="tag warn">бланк не назначен</span>'}<div class="modal-actions" style="justify-content:flex-start;margin-top:10px"><button class="secondary small" id="s-tpl">Бланки</button><button class="secondary small" id="s-tpl-eff">Эффект бланков</button></div>
        <h4 style="margin:14px 0 6px">Претензии по статусам</h4>${p.claimsByStatus.map((x) => `<span class="tag">${esc(CLAIM_STATUS[x.status] || x.status)}: ${x.n}</span>`).join(' ') || '<span class="hint">нет</span>'}
        <h4 style="margin:14px 0 6px">Стадии дел CRM</h4>${p.stages.map((x) => `<span class="tag">${esc(x.title)}: ${x.count}</span>`).join(' ') || '<span class="hint">нет должников</span>'}</div>
      <div class="panel"><h4 style="margin:0 0 8px">Динамика долга</h4>${p.series.length >= 2 ? ui.lineChart(p.series.map((x) => String(x.at).slice(0, 10)), [{ name: 'Долг + пени', color: '#B91827', values: p.series.map((x) => x.total) }]) : '<div class="hint">Нужно минимум две выгрузки</div>'}</div></div>
      <h4>Крупнейшие должники</h4><div class="table-wrap"><table><thead><tr><th>Потребитель</th><th class="num">Долг + пени</th><th>Претензия</th><th>Стадия CRM</th></tr></thead><tbody>${p.top.map((d) => `<tr><td>${ui.xl('consumer', d.consumer_id, d.consumer)}</td><td class="num">${money(d.total)}</td><td><span class="tag ${CLAIM_CLS[d.claim_state]}">${esc(CLAIM_STATE[d.claim_state])}</span></td><td>${esc(d.stage_title || '—')}</td></tr>`).join('') || '<tr><td colspan="4" class="empty-state">Должников нет</td></tr>'}</tbody></table></div>`, 'xwide');
    ui.onModalClose(() => { current = null; stack.length = 0; });
    bindBack();
    $('#s-edit').onclick = () => { closeModal(); ui.supplierForm(id); };
    $('#s-cons').onclick = () => { closeModal(); go('consumers', { supplierId: id }); };
    $('#s-claims').onclick = () => { closeModal(); go('claims', { search: s.name }); };
    $('#s-crm').onclick = () => { closeModal(); go('crm', { search: s.name }); };
    $('#s-an').onclick = () => { closeModal(); go('studio', { tab: 'overview', supplierId: id }); };
    $('#s-tpl').onclick = () => { closeModal(); go('templates'); };
    $('#s-tpl-eff').onclick = () => { closeModal(); go('studio', { tab: 'rank', by: 'template' }); };
  }

  // ---------- глобальный поиск (Ctrl+K) ----------
  let pal = null, palItems = [], palIdx = 0;
  function closePalette() { if (pal) { pal.remove(); pal = null; } }
  function openPalette() {
    if (pal) return;
    pal = document.createElement('div');
    pal.className = 'palette'; pal.innerHTML = '<div class="pal-card"><input id="pal-q" placeholder="Потребитель, поставщик, договор, КП, адрес, № претензии, Email, ИНН…" autocomplete="off"><div id="pal-res" class="pal-res"><div class="hint" style="margin:12px 16px">Введите минимум 2 символа. ↑ ↓ — выбор, Enter — открыть, Esc — закрыть</div></div></div>';
    document.body.appendChild(pal);
    pal.addEventListener('mousedown', (e) => { if (e.target === pal) closePalette(); });
    const q = $('#pal-q', pal); q.focus();
    q.addEventListener('input', ui.debounce(search, 180));
    q.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePalette();
      else if (e.key === 'ArrowDown') { palIdx = Math.min(palItems.length - 1, palIdx + 1); mark(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { palIdx = Math.max(0, palIdx - 1); mark(); e.preventDefault(); }
      else if (e.key === 'Enter' && palItems[palIdx]) { const it = palItems[palIdx]; closePalette(); it.run(); }
    });
  }
  const mark = () => { $$('.pal-item', pal).forEach((el, i) => el.classList.toggle('on', i === palIdx)); const el = $$('.pal-item', pal)[palIdx]; if (el) el.scrollIntoView({ block: 'nearest' }); };
  async function search() {
    const t = $('#pal-q', pal).value.trim();
    const box = $('#pal-res', pal);
    if (t.length < 2) { palItems = []; box.innerHTML = '<div class="hint" style="margin:12px 16px">Введите минимум 2 символа</div>'; return; }
    const r = await run(() => uc.linkSearch(t)); if (!r || !pal) return;
    palItems = [];
    const sec = (title, list, mk) => { if (!list.length) return ''; const start = palItems.length; list.forEach((x) => palItems.push(mk(x))); return `<div class="pal-sec">${title}</div>${palItems.slice(start).map((it, i) => `<div class="pal-item" data-i="${start + i}"><span class="ic">${it.icon}</span><span class="grow"><b>${esc(it.title)}</b><small>${esc(it.sub)}</small></span><span class="muted">${esc(it.right || '')}</span></div>`).join('')}`; };
    box.innerHTML = sec('Потребители', r.consumers, (x) => ({ icon: '♙', title: x.name, sub: [x.email || 'нет Email', x.inn && 'ИНН ' + x.inn, x.case_id && 'есть дело в CRM'].filter(Boolean).join(' · '), right: x.total > 0 ? rub(x.total) : 'долга нет', run: () => open('consumer', x.id) }))
      + sec('Поставщики', r.suppliers, (x) => ({ icon: '▤', title: x.name, sub: `${x.ao || 'Без АО'} · договоров: ${x.contracts}`, right: '', run: () => open('supplier', x.id) }))
      + sec('Претензии', r.claims, (x) => ({ icon: '▧', title: `№ ${x.claim_ref || x.id} — ${x.consumer}`, sub: CLAIM_STATUS[x.status] || x.status, right: rub(x.total), run: () => open('claim', x.id) }))
      || '<div class="hint" style="margin:12px 16px">Ничего не найдено</div>';
    palIdx = 0; mark();
    $$('.pal-item', box).forEach((el) => { el.onmousemove = () => { palIdx = Number(el.dataset.i); mark(); }; el.onclick = () => { const it = palItems[Number(el.dataset.i)]; closePalette(); it.run(); }; });
  }
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); pal ? closePalette() : openPalette(); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); ui.back(); }
  });
  $('#open-search').onclick = openPalette;

  // ---------- плитки «Обзора» ведут в нужный раздел ----------
  $$('.stat[data-link]').forEach((el) => {
    el.style.cursor = 'pointer';
    el.addEventListener('click', () => { const l = el.dataset.link; if (l === 'consumers-noemail') go('consumers', { email: 'missing', debt: 'debt' }); else go(l); });
  });

  window.ucHub = { open, openPalette };
})();
