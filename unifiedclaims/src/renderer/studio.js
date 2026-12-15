// Аналитический центр (v1.7.0). Подключается после app.js, crm.js, hub.js.
// Все вкладки строятся на единой таблице фактов (договор + претензия + отправка + дело CRM + динамика), поэтому цифры согласованы между собой.
(() => {
  'use strict';
  const ui = window.ucUi, uc = window.uc;
  const { $, $$, esc, money, fmtDate, run, toast, go, xl, short } = ui;

  const rub = (n) => money(n) + ' ₽';
  const pct = (x, d = 0) => (x === null || x === undefined ? '—' : (x * 100).toFixed(d).replace('.', ',') + ' %');
  const num = (n) => Math.round(Number(n) || 0).toLocaleString('ru-RU');
  const C = { navy: '#B91827', blue: '#8c8c8c', green: '#4fb585', red: '#d9776c', amber: '#e0a64f', grey: '#CCCCCC', violet: '#5a5a5a' };
  const kpi = (label, value, sub = '', extra = '', attrs = '') => `<div class="an-kpi ${extra}" ${attrs}><span>${label}</span><b>${value}</b><small>${sub || '&nbsp;'}</small></div>`;
  const dsigned = (n) => (n === null || n === undefined ? '—' : `<span class="${n > 0 ? 'up' : n < 0 ? 'down' : ''}">${ui.signed(n)} ₽</span>`);
  const CLAIM_STATE = { none: 'Претензии нет', draft: 'Не подтверждена', ready: 'Подтверждена, не отправлена', sent: 'Направлена', delivered: 'Доставлена', bounced: 'Не доставлена' };

  const TABS = [['overview', 'Сводка'], ['actions', 'Что делать'], ['flow', 'Поток долга'], ['pivot', 'Сводные таблицы'], ['forecast', 'Прогноз'], ['rank', 'Рейтинги'], ['anom', 'Аномалии'], ['cohort', 'Когорты претензий']];
  const S = {
    tab: 'overview', ao: '', district: '', supplierId: '', assignee: '', by: 'supplier', flowFrom: '', flowTo: '', horizon: 6, anomType: '',
    pivot: { rows: 'ao', cols: '', measure: 'total', topN: 15 },
    view: null, actionsN: 0, meta: null, suppliers: [], assignees: [], aoStats: [], lastCtx: null, sort: { key: '', dir: 'desc' }, openAct: '',
  };
  const flt = () => { const f = {}; if (S.ao) f.ao = S.ao; if (S.district) f.district = S.district; if (S.supplierId) f.supplierId = Number(S.supplierId); if (S.assignee) f.assignee = S.assignee; return f; };

  // ---------- каркас ----------
  async function load() {
    const vc = ui.viewCtx();
    if (vc && vc !== S.lastCtx && Object.keys(vc).length) {
      S.lastCtx = vc;
      S.tab = vc.tab || 'overview'; S.ao = vc.ao || ''; S.district = ''; S.supplierId = vc.supplierId ? String(vc.supplierId) : ''; S.assignee = vc.assignee || '';
      if (vc.by) S.by = vc.by;
      S.flowTo = vc.toBatch ? String(vc.toBatch) : ''; S.flowFrom = '';
    }
    if (!S.meta) S.meta = await run(() => uc.insMeta());
    S.aoStats = (await ui.loadAoStats()) || [];
    S.suppliers = (await run(() => uc.listSuppliers(''))) || [];
    S.assignees = (await run(() => uc.crmAssignees())) || [];
    shell();
    await render();
  }
  function shell() {
    const aoRow = S.aoStats.find((r) => (r.ao || '__none__') === S.ao);
    const sups = S.suppliers.filter((s) => !S.ao || (String(s.ao || '').trim() || '__none__') === S.ao);
    if (S.supplierId && !sups.some((s) => String(s.id) === S.supplierId)) S.supplierId = '';
    $('#studio-root').innerHTML = `
      <div class="toolbar"><div><h2>Аналитический центр</h2><p>Единая картина долга: возраст, концентрация, воронка взыскания, поток между выгрузками, прогноз и рекомендации. Данные берутся из импорта, претензий, Outlook и CRM одновременно</p></div>
        <div class="tools"><button class="secondary" id="st-export">⇩ Выгрузить таблицу в Excel</button><button class="secondary" id="st-compare">Сравнение выгрузок →</button></div></div>
      <div class="filters"><select id="st-ao"><option value="">Все АО</option>${S.aoStats.map((r) => `<option value="${esc(r.ao || '__none__')}" ${S.ao === (r.ao || '__none__') ? 'selected' : ''}>${esc(r.ao || 'Без АО')}</option>`).join('')}</select>
        <select id="st-district" class="${aoRow && aoRow.districts.length ? '' : 'hidden'}"><option value="">Все районы</option>${(aoRow ? aoRow.districts : []).map((d) => `<option value="${esc(d)}" ${S.district === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select>
        <select id="st-supplier"><option value="">Все поставщики</option>${sups.map((s) => `<option value="${s.id}" ${S.supplierId === String(s.id) ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
        <select id="st-assignee"><option value="">Все ответственные</option><option value="__none__" ${S.assignee === '__none__' ? 'selected' : ''}>Не назначен</option>${S.assignees.map((a) => `<option value="${esc(a)}" ${S.assignee === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
        <span class="hint" style="margin:0 0 0 auto" id="st-scope"></span></div>
      <div class="main-tabs" id="st-tabs">${TABS.map(([k, t]) => `<button type="button" class="main-tab ${S.tab === k ? 'active' : ''}" data-st="${k}">${t}${k === 'actions' && S.actionsN ? `<b>${S.actionsN}</b>` : ''}</button>`).join('')}</div>
      <div id="st-body"><div class="hint">Загрузка…</div></div>`;
    $('#st-ao').onchange = () => { S.ao = $('#st-ao').value; S.district = ''; S.supplierId = ''; shell(); render(); };
    $('#st-district').onchange = () => { S.district = $('#st-district').value; render(); };
    $('#st-supplier').onchange = () => { S.supplierId = $('#st-supplier').value; render(); };
    $('#st-assignee').onchange = () => { S.assignee = $('#st-assignee').value; render(); };
    $$('[data-st]').forEach((b) => (b.onclick = () => { S.tab = b.dataset.st; S.view = null; $$('[data-st]').forEach((x) => x.classList.toggle('active', x === b)); render(); }));
    $('#st-export').onclick = exportView;
    $('#st-compare').onclick = () => go('analytics', { tab: 'compare', ao: S.ao, supplierId: S.supplierId ? Number(S.supplierId) : undefined });
  }
  async function exportView() {
    const v = S.view;
    if (!v || !v.rows.length) return toast('На этой вкладке нет таблицы для выгрузки');
    if (await run(() => uc.exportTable({ title: `Аналитика — ${v.title}`, header: v.header, rows: v.rows }))) toast('Таблица выгружена в Excel');
  }
  async function render() {
    const body = $('#st-body'); if (!body) return;
    body.innerHTML = '<div class="hint">Расчёт…</div>';
    S.view = null;
    const fn = { overview: rOverview, actions: rActions, flow: rFlow, pivot: rPivot, forecast: rForecast, rank: rRank, anom: rAnom, cohort: rCohort }[S.tab];
    await fn(body);
    refreshActionsBadge();
  }
  async function refreshActionsBadge() {
    const a = await run(() => uc.insActions(flt())); if (!a) return;
    S.actionsN = a.filter((x) => x.severity === 'high').length || a.length;
    const b = $('[data-st="actions"]'); if (b) b.innerHTML = `Что делать${S.actionsN ? `<b>${S.actionsN}</b>` : ''}`;
  }
  const empty = (t) => `<div class="panel"><div class="empty-state">${t}</div></div>`;
  const NO_DATA = 'Нет данных: загрузите реестр на вкладке «Импорт». Аналитика строится по договорам с задолженностью.';

  // ---------- элементы графики ----------
  const hbars = (items, { max, fmt = (v) => rub(v), color = C.navy, onClick = false } = {}) => {
    const m = max || Math.max(1, ...items.map((i) => i.value));
    return items.map((i, k) => `<div class="hbar ${onClick ? 'click' : ''}" ${onClick ? `data-hb="${k}"` : ''}><span class="nm" title="${esc(i.name)}">${esc(i.name)}</span><span class="track"><i style="width:${Math.max(1, (i.value / m) * 100)}%;background:${i.color || color}"></i></span><span class="v">${i.label !== undefined ? i.label : fmt(i.value)}</span></div>`).join('') || '<div class="hint" style="margin:0">Нет данных</div>';
  };
  const axisY = (max, W, H, pl, pr, pt, pb, fmt = short) => [0, 1, 2, 3, 4].map((k) => { const v = (max * k) / 4, y = pt + (H - pt - pb) * (1 - k / 4); return `<line class="grid" x1="${pl}" x2="${W - pr}" y1="${y}" y2="${y}"/><text x="${pl - 6}" y="${y + 3}" text-anchor="end">${fmt(v)}</text>`; }).join('');

  function paretoChart(rows) {
    if (!rows.length) return '';
    const W = 720, H = 250, pl = 58, pr = 44, pt = 12, pb = 28, n = rows.length;
    const max = Math.max(...rows.map((r) => r.total)) * 1.08, bw = (W - pl - pr) / n;
    const y = (v) => pt + (H - pt - pb) * (1 - v / max), yp = (p) => pt + (H - pt - pb) * (1 - p);
    const col = { A: C.red, B: C.amber, C: C.blue };
    const bars = rows.map((r, i) => `<rect x="${pl + i * bw + 3}" y="${y(r.total)}" width="${bw - 6}" height="${H - pb - y(r.total)}" fill="${col[r.cls]}" rx="2"><title>${esc(r.consumer)} · ${money(r.total)} ₽ · ${pct(r.share, 1)} · класс ${r.cls}</title></rect><text x="${pl + i * bw + bw / 2}" y="${H - 10}" text-anchor="middle">${i + 1}</text>`).join('');
    const line = rows.map((r, i) => `${i ? 'L' : 'M'}${(pl + i * bw + bw / 2).toFixed(1)},${yp(r.cum).toFixed(1)}`).join(' ');
    const right = [0, 0.25, 0.5, 0.75, 1].map((p) => `<text x="${W - pr + 6}" y="${yp(p) + 3}" font-size="10">${Math.round(p * 100)}%</text>`).join('');
    return `<svg class="an-line" viewBox="0 0 ${W} ${H}">${axisY(max, W, H, pl, pr, pt, pb)}${bars}<line x1="${pl}" x2="${W - pr}" y1="${yp(0.8)}" y2="${yp(0.8)}" stroke="#8a91a0" stroke-dasharray="4 4"/><path d="${line}" fill="none" stroke="${C.navy}" stroke-width="2"/>${right}</svg>
      <div class="an-legend"><span><i style="background:${col.A}"></i>A — первые 80 % долга</span><span><i style="background:${col.B}"></i>B — до 95 %</span><span><i style="background:${col.C}"></i>C — остальные</span><span><i style="background:${C.navy}"></i>накопленная доля</span></div>`;
  }

  function waterfallChart(steps) {
    const W = 720, H = 280, pl = 74, pr = 14, pt = 22, pb = 48, n = steps.length, bw = (W - pl - pr) / n;
    let cum = 0; const bars = [];
    steps.forEach((s) => {
      if (s.kind === 'total') { bars.push({ s, lo: 0, hi: s.value }); cum = s.value; }
      else { const a = cum, b = cum + s.value; bars.push({ s, lo: Math.min(a, b), hi: Math.max(a, b) }); cum = b; }
    });
    // Если изменения малы относительно итога, ось обрезается — иначе шаги водопада не видны
    const run = bars.map((b) => (b.s.kind === 'total' ? b.s.value : b.s.value > 0 ? b.hi : b.lo)).concat(bars.map((b) => b.hi), bars.filter((b) => b.s.kind !== 'total').map((b) => b.lo));
    const top = Math.max(...bars.map((b) => b.hi), 1), bottom = Math.min(...run);
    const span = Math.max(1, top - bottom), delta = Math.max(...bars.filter((b) => b.s.kind !== 'total').map((b) => b.hi - b.lo), 0);
    const cut = delta > 0 && delta < top * 0.25;
    const axisMin = cut ? Math.max(0, bottom - span * 0.6) : 0, axisMax = cut ? top + span * 0.15 : top * 1.1;
    const y = (v) => pt + (H - pt - pb) * (1 - (v - axisMin) / (axisMax - axisMin || 1));
    const fmt = (v) => (Math.abs(v) >= 10000 ? short(v) : money(Math.round(v)));
    const grid = [0, 1, 2, 3, 4].map((k) => { const v = axisMin + ((axisMax - axisMin) * k) / 4; return `<line class="grid" x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}"/><text x="${pl - 6}" y="${y(v) + 3}" text-anchor="end">${cut ? money(Math.round(v)) : fmt(v)}</text>`; }).join('');
    const col = (s) => (s.kind === 'total' ? C.navy : s.kind === 'up' ? C.red : C.green);
    const body = bars.map((b, i) => {
      const x = pl + i * bw + 8, w = bw - 16, yTop = y(b.hi), hgt = Math.max(3, y(Math.max(b.lo, axisMin)) - y(b.hi));
      const label = b.s.kind === 'total' ? fmt(b.s.value) : b.s.value === 0 ? '0' : (b.s.value > 0 ? '+' : '−') + fmt(Math.abs(b.s.value));
      const lvl = y(b.s.kind === 'total' ? b.s.value : (b.s.value > 0 ? b.hi : b.lo));
      const conn = i < bars.length - 1 ? `<line x1="${x + w}" x2="${x + bw}" y1="${lvl}" y2="${lvl}" stroke="#b9bfcc" stroke-dasharray="3 3"/>` : '';
      return `<rect x="${x}" y="${yTop}" width="${w}" height="${hgt}" fill="${col(b.s)}" rx="3"><title>${esc(b.s.title)}: ${money(b.s.value)} ₽${b.s.count !== undefined ? ' · ' + b.s.count + ' должн.' : ''}</title></rect>${conn}<text x="${x + w / 2}" y="${yTop - 5}" text-anchor="middle" style="font-weight:600;fill:#2E2E2E">${label}</text><text x="${x + w / 2}" y="${H - 28}" text-anchor="middle">${esc(b.s.title)}</text>${b.s.count !== undefined ? `<text x="${x + w / 2}" y="${H - 14}" text-anchor="middle" style="fill:#9aa1ae">${b.s.count} должн.</text>` : ''}`;
    }).join('');
    return `<svg class="an-line" viewBox="0 0 ${W} ${H}">${grid}${body}</svg>${cut ? '<div class="hint" style="margin:2px 0 0">Ось обрезана, чтобы были видны небольшие изменения: высота столбцов «Было» и «Стало» не пропорциональна полной сумме.</div>' : ''}`;
  }

  function forecastChart(points, fc, horizon) {
    const W = 720, H = 260, pl = 62, pr = 14, pt = 14, pb = 28;
    const hist = points.map((p) => p.y), f = fc.forecast;
    const all = [...hist, ...f.map((x) => x.hi), ...f.map((x) => x.lo)];
    const max = Math.max(...all, 1) * 1.05, min = Math.min(...all) * 0.9;
    const N = hist.length + f.length, x = (i) => pl + (i * (W - pl - pr)) / (N - 1), y = (v) => pt + (H - pt - pb) * (1 - (v - min) / (max - min || 1));
    const grid = [0, 1, 2, 3, 4].map((k) => { const v = min + ((max - min) * k) / 4; return `<line class="grid" x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}"/><text x="${pl - 6}" y="${y(v) + 3}" text-anchor="end">${short(v)}</text>`; }).join('');
    const hp = hist.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    const fp = [`M${x(hist.length - 1).toFixed(1)},${y(hist[hist.length - 1]).toFixed(1)}`, ...f.map((q, i) => `L${x(hist.length + i).toFixed(1)},${y(q.y).toFixed(1)}`)].join(' ');
    const band = [`${x(hist.length - 1).toFixed(1)},${y(hist[hist.length - 1]).toFixed(1)}`, ...f.map((q, i) => `${x(hist.length + i).toFixed(1)},${y(q.hi).toFixed(1)}`), ...f.map((q, i) => `${x(hist.length + f.length - 1 - i).toFixed(1)},${y(f[f.length - 1 - i].lo).toFixed(1)}`)].join(' ');
    const labels = [...points.map((p) => p.date.slice(5).split('-').reverse().join('.')), ...f.map((q) => q.date.slice(5).split('-').reverse().join('.'))];
    const step = Math.ceil(N / 8);
    const xl2 = labels.map((l, i) => (i % step === 0 || i === N - 1 ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${l}</text>` : '')).join('');
    const dots = hist.map((v, i) => `<circle cx="${x(i)}" cy="${y(v)}" r="3.2" fill="${C.navy}"><title>${points[i].date}: ${money(v)} ₽</title></circle>`).join('') + f.map((q, i) => `<circle cx="${x(hist.length + i)}" cy="${y(q.y)}" r="3.2" fill="#fff" stroke="${C.violet}" stroke-width="2"><title>${q.date}: ${money(q.y)} ₽ (коридор ${money(q.lo)} – ${money(q.hi)})</title></circle>`).join('');
    return `<svg class="an-line" viewBox="0 0 ${W} ${H}">${grid}${xl2}<polygon points="${band}" fill="${C.violet}" opacity=".16"/><line x1="${x(hist.length - 1)}" x2="${x(hist.length - 1)}" y1="${pt}" y2="${H - pb}" stroke="#c9ceda" stroke-dasharray="3 3"/><path d="${hp}" fill="none" stroke="${C.navy}" stroke-width="2.2"/><path d="${fp}" fill="none" stroke="${C.violet}" stroke-width="2.2" stroke-dasharray="6 4"/>${dots}</svg>
      <div class="an-legend"><span><i style="background:${C.navy}"></i>факт по выгрузкам</span><span><i style="background:${C.violet}"></i>прогноз (${horizon} шагов), заливка — коридор ≈80 %</span></div>`;
  }

  // ---------- таблица с сортировкой, экспортом и ссылками ----------
  function table(box, title, cols, rows, { sortKey = '', dir = 'desc', max = 500 } = {}) {
    const st = { key: sortKey, dir };
    const getters = Object.fromEntries(cols.map((c) => [c.key, c.sort || ((r) => r[c.key])]));
    const draw = () => {
      const list = ui.sortBy(rows, st, getters);
      S.view = { title, header: cols.filter((c) => !c.noExport).map((c) => c.label.replace(/<[^>]+>/g, '')), rows: list.map((r) => cols.filter((c) => !c.noExport).map((c) => (c.exp ? c.exp(r) : r[c.key] ?? ''))) };
      box.innerHTML = `<div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}" data-sort="${c.key}">${c.label}</th>`).join('')}</tr></thead><tbody>${list.slice(0, max).map((r) => `<tr>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r) : esc(r[c.key] ?? '')}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}" class="empty-state">Нет данных</td></tr>`}</tbody></table></div>${list.length > max ? `<div class="hint">Показаны первые ${max} из ${list.length}; в Excel выгружаются все</div>` : ''}`;
      ui.initSort($('table', box), st, draw);
    };
    draw();
  }

  // Список должников для среза (клик по столбцу гистограммы, ячейке сводной таблицы)
  async function drill(title, spec) {
    const r = await run(() => uc.insDrill({ filter: flt(), spec })); if (!r) return;
    ui.modal(title, `<div class="hint" style="margin:0 0 8px">Должников: <b>${r.count}</b> · сумма <b>${rub(r.total)}</b>${r.count > r.rows.length ? ` · показаны первые ${r.rows.length}` : ''}</div>
      <div class="table-wrap"><table><thead><tr><th>Потребитель</th><th>Поставщик</th><th class="num">Долг + пени</th><th class="num">Возраст, дн.</th><th>Претензия</th><th>Стадия CRM</th></tr></thead><tbody>${r.rows.map((x) => `<tr><td>${xl('consumer', x.consumer_id, x.consumer)}</td><td>${esc(x.suppliers)}</td><td class="num">${money(x.total)}</td><td class="num">${x.age_days}</td><td>${esc(CLAIM_STATE[x.claim_state] || x.claim_state)}</td><td>${esc(x.stage_title || '—')}${x.assignee ? `<small>${esc(x.assignee)}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>
      <div class="modal-actions"><button class="secondary" id="dr-x">⇩ В Excel</button><button class="primary" id="dr-ok">Закрыть</button></div>`, 'wide');
    $('#dr-ok').onclick = ui.closeModal;
    $('#dr-x').onclick = () => run(() => uc.exportTable({ title: `Аналитика — ${title}`, header: ['Потребитель', 'Поставщик', 'Долг', 'Пени', 'Итого', 'Возраст, дн.', 'Претензия', 'Стадия CRM', 'Ответственный'], rows: r.rows.map((x) => [x.consumer, x.suppliers, x.debt, x.penalty, x.total, x.age_days, CLAIM_STATE[x.claim_state] || x.claim_state, x.stage_title, x.assignee]) }));
  }

  // ================= СВОДКА =================
  async function rOverview(body) {
    const o = await run(() => uc.insOverview(flt())); if (!o) return;
    if (!o.kpi.contracts) { body.innerHTML = empty(NO_DATA); return; }
    const k = o.kpi, cc = o.concentration;
    $('#st-scope').textContent = o.batch ? `Данные на ${fmtDate(o.batch.imported_at).slice(0, 10)} · выгрузок в истории: ${o.batchesCount}` : '';
    const hhiTxt = cc.hhi < 1500 ? 'низкая концентрация' : cc.hhi < 2500 ? 'умеренная концентрация' : 'высокая концентрация';
    // автоматические выводы
    const ins = [];
    if (cc.top10 > 0.5) ins.push(['warn', `10 крупнейших должников держат ${pct(cc.top10)} долга — работа с ними даст основной эффект.`]);
    if (k.overYear > 0.3) ins.push(['err', `${pct(k.overYear)} долга старше года: риск исковой давности растёт, подготовьте передачу юристам.`]);
    if (k.coverage < 0.5) ins.push(['warn', `Претензии направлены только по ${pct(k.coverage)} суммы долга — есть резерв для массовой рассылки.`]);
    if (k.noEmail) ins.push(['warn', `${num(k.noEmail)} должников без Email: претензию из программы им не отправить.`]);
    if (o.movement && o.movement.delta.total > 0) ins.push(['err', `С прошлой выгрузки долг вырос на ${rub(o.movement.delta.total)}; новых должников — ${o.movement.counts.new}.`]);
    if (o.movement && o.movement.delta.total < 0) ins.push(['ok', `С прошлой выгрузки долг снизился на ${rub(-o.movement.delta.total)}; полностью погасили ${o.movement.counts.repaid}.`]);
    if (k.penaltyShare > 0.3) ins.push(['warn', `Доля пеней — ${pct(k.penaltyShare)}: проверьте расчёт и применимость.`]);
    body.innerHTML = `
      <div class="an-kpis">
        ${kpi('Долг + пени', rub(k.total), `долг ${money(k.debt)} · пени ${money(k.penalty)}`)}
        ${kpi('Должников', num(k.debtors), `договоров: ${num(k.contracts)}`)}
        ${kpi('Средний / медианный долг', `${short(k.avg)} / ${short(k.median)}`, 'на должника, ₽')}
        ${kpi('Возраст долга (средневзв.)', `${num(k.avgAge)} дн.`, `старше года: ${pct(k.overYear)}`)}
        ${kpi('Охват претензиями', pct(k.coverage), 'доля суммы с направленной претензией', 'click', 'data-go="actions"')}
        ${kpi('Доля пеней', pct(k.penaltyShare, 1), 'от долга + пени')}
        ${kpi('Без Email', num(k.noEmail), 'должников — нельзя отправить', 'click', 'data-go="noemail"')}
        ${kpi('Без дела в CRM', num(k.noCase), 'нет ответственного и задач', 'click', 'data-go="nocase"')}
      </div>
      ${ins.length ? `<div class="panel ins-panel"><h3>Ключевые выводы</h3>${ins.map(([c, t]) => `<div class="ins ${c}"><i></i><span>${esc(t)}</span></div>`).join('')}</div>` : ''}
      <div class="an-cols"><div class="panel"><div class="panel-head"><h3>Возраст долга</h3><p>Нажмите на строку — откроется список должников</p></div><div id="ov-aging">${hbars(o.aging.map((b) => ({ name: b.title, value: b.total, label: `${short(b.total)} · ${pct(b.share)}`, color: b.id === 'b4' ? C.red : b.id === 'b3' ? C.amber : C.navy })), { onClick: true })}</div></div>
        <div class="panel"><div class="panel-head"><h3>Воронка взыскания</h3><p>Должники по этапам и конверсия от предыдущего шага</p></div><div id="ov-funnel">${hbars(o.funnel.map((f, i) => ({ name: f.title, value: f.count, label: `${num(f.count)} · ${short(f.amount)}${i ? ' · ' + pct(o.funnel[i - 1].count ? f.count / o.funnel[i - 1].count : 0) : ''}`, color: i === 0 ? C.grey : C.blue })), { max: o.funnel[0].count || 1 })}</div></div></div>
      <div class="panel"><div class="panel-head"><h3>Парето: кто формирует долг</h3><p>ABC-анализ — ${o.pareto.classes.map((c) => `<b>${c.cls}</b>: ${num(c.count)} должн. (${pct(c.countShare)}) = ${pct(c.share)} долга`).join(' · ')}</p></div>${paretoChart(o.pareto.top)}
        <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>#</th><th>Потребитель</th><th>Поставщик</th><th class="num">Долг + пени</th><th class="num">Доля</th><th class="num">Накоплено</th><th>Класс</th></tr></thead><tbody>${o.pareto.top.slice(0, 10).map((r, i) => `<tr><td>${i + 1}</td><td>${xl('consumer', r.consumer_id, r.consumer)}</td><td>${esc(r.suppliers)}</td><td class="num">${money(r.total)}</td><td class="num">${pct(r.share, 1)}</td><td class="num">${pct(r.cum, 1)}</td><td><span class="tag ${r.cls === 'A' ? 'err' : r.cls === 'B' ? 'warn' : ''}">${r.cls}</span></td></tr>`).join('')}</tbody></table></div></div>
      <div class="an-cols"><div class="panel"><div class="panel-head"><h3>Концентрация долга</h3><p>${hhiTxt}</p></div>
          ${hbars([{ name: 'Топ-1', value: cc.top1, label: pct(cc.top1, 1) }, { name: 'Топ-5', value: cc.top5, label: pct(cc.top5, 1) }, { name: 'Топ-10', value: cc.top10, label: pct(cc.top10, 1) }], { max: 1 })}
          <div class="hint">Индекс Херфиндаля–Хиршмана: <b>${num(cc.hhi)}</b> из 10 000 · коэффициент Джини: <b>${cc.gini.toFixed(2).replace('.', ',')}</b> (0 — долг размазан поровну, 1 — у одного должника)</div></div>
        <div class="panel"><div class="panel-head"><h3>Приоритет дел в CRM</h3><p>Должники по уровню приоритета взыскания</p></div>
          ${hbars([{ name: 'Высокий', value: o.levels.high, color: C.red }, { name: 'Средний', value: o.levels.medium, color: C.amber }, { name: 'Низкий', value: o.levels.low, color: C.green }, { name: 'Нет дела', value: o.levels.none, color: C.grey }], { fmt: num })}
          ${o.movement ? `<div class="hint">С прошлой выгрузки: новых <b>${o.movement.counts.new}</b> · погасили <b>${o.movement.counts.repaid}</b> · вырос <b>${o.movement.counts.grew}</b> · снизился <b>${o.movement.counts.fell}</b> — <a href="#" id="ov-flow">подробнее в «Потоке долга» →</a></div>` : '<div class="hint">Для сравнения с прошлой выгрузкой нужна ещё одна загрузка реестра.</div>'}</div></div>`;
    $$('[data-go]', body).forEach((el) => (el.onclick = () => {
      const g = el.dataset.go;
      if (g === 'actions') { S.tab = 'actions'; shell(); render(); }
      else if (g === 'noemail') go('consumers', { email: 'missing', debt: 'debt', ao: S.ao || undefined, supplierId: S.supplierId ? Number(S.supplierId) : undefined });
      else if (g === 'nocase') go('crm', {});
    }));
    $$('#ov-aging [data-hb]', body).forEach((el) => (el.onclick = () => drill(`Возраст долга: ${o.aging[Number(el.dataset.hb)].title}`, { rows: 'age', rowKey: o.aging[Number(el.dataset.hb)].title })));
    const fl = $('#ov-flow'); if (fl) fl.onclick = (e) => { e.preventDefault(); S.tab = 'flow'; shell(); render(); };
    S.view = { title: 'Крупнейшие должники', header: ['Потребитель', 'Поставщик', 'Долг + пени', 'Доля', 'Накоплено', 'Класс'], rows: o.pareto.top.map((r) => [r.consumer, r.suppliers, r.total, Math.round(r.share * 1000) / 10, Math.round(r.cum * 1000) / 10, r.cls]) };
  }

  // ================= ЧТО ДЕЛАТЬ =================
  async function rActions(body) {
    const acts = await run(() => uc.insActions(flt())); if (!acts) return;
    if (!acts.length) { body.innerHTML = empty('Срочных действий нет — все правила выполнены. 🎉 Загрузите свежий реестр, чтобы обновить картину.'); return; }
    const SEV = { high: ['err', 'Срочно'], med: ['warn', 'Важно'], low: ['', 'Можно позже'] };
    body.innerHTML = `<div class="hint" style="margin:0 0 10px">Список строится правилами по всем модулям сразу (претензии, Outlook, CRM, динамика долга). Нажмите «Показать должников», чтобы увидеть, с кого начать, или «Открыть» — перейти к действию в нужном разделе.</div>
      ${acts.map((a) => `<div class="panel act-card" data-act="${a.id}"><div class="act-head"><span class="tag ${SEV[a.severity][0]}">${SEV[a.severity][1]}</span><div class="grow"><b>${esc(a.title)}</b><small>${esc(a.why)}</small></div><div class="act-num"><b>${num(a.count)}</b><small>должников</small></div><div class="act-num"><b>${short(a.amount)} ₽</b><small>сумма</small></div>
        <button class="secondary small" data-show="${a.id}">${S.openAct === a.id ? 'Скрыть' : 'Показать должников'}</button>${a.target ? `<button class="primary small" data-do="${a.id}">${esc(a.cta)} →</button>` : ''}</div>
        ${S.openAct === a.id ? `<div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Потребитель</th><th>Поставщик</th><th class="num">Долг + пени</th></tr></thead><tbody>${a.items.slice(0, 50).map((x) => `<tr><td>${xl('consumer', x.consumer_id, x.consumer)}</td><td>${esc(x.suppliers)}</td><td class="num">${money(x.total)}</td></tr>`).join('')}</tbody></table></div>${a.items.length > 50 ? `<div class="hint">Показаны 50 из ${a.count}; в Excel — все</div>` : ''}<div class="modal-actions" style="justify-content:flex-start"><button class="secondary small" data-xl="${a.id}">⇩ В Excel</button></div>` : ''}</div>`).join('')}`;
    $$('[data-show]', body).forEach((b) => (b.onclick = () => { S.openAct = S.openAct === b.dataset.show ? '' : b.dataset.show; rActions(body); }));
    $$('[data-do]', body).forEach((b) => (b.onclick = async () => {
      const a = acts.find((x) => x.id === b.dataset.do);
      if (a.target.ctx && a.target.ctx.sync) { const r = await run(() => uc.crmSync()); if (r) toast(`Дел открыто: ${r.opened}`); go('crm', {}); return; }
      go(a.target.view, { ...a.target.ctx, ao: S.ao || undefined, supplierId: S.supplierId ? Number(S.supplierId) : undefined });
    }));
    $$('[data-xl]', body).forEach((b) => (b.onclick = () => { const a = acts.find((x) => x.id === b.dataset.xl); run(() => uc.exportTable({ title: `Действие — ${a.title}`, header: ['Потребитель', 'Поставщик', 'Долг + пени'], rows: a.items.map((x) => [x.consumer, x.suppliers, x.total]) })); }));
    S.view = { title: 'Что делать', header: ['Действие', 'Важность', 'Должников', 'Сумма', 'Почему'], rows: acts.map((a) => [a.title, SEV[a.severity][1], a.count, a.amount, a.why]) };
  }

  // ================= ПОТОК ДОЛГА =================
  async function rFlow(body) {
    const r = await run(() => uc.insFlow({ ...flt(), fromBatch: S.flowFrom ? Number(S.flowFrom) : undefined, toBatch: S.flowTo ? Number(S.flowTo) : undefined })); if (!r) return;
    if (!r.ok) { body.innerHTML = empty(r.reason === 'need-two' ? 'Для анализа потока нужно минимум две загрузки реестра. После следующей загрузки здесь появится «водопад»: сколько долга пришло, сколько оплатили и кто повлиял больше всего.' : 'Не удалось сравнить выбранные выгрузки.'); return; }
    S.flowFrom = String(r.from.id); S.flowTo = String(r.to.id);
    const opt = (sel) => r.batches.map((b) => `<option value="${b.id}" ${String(b.id) === sel ? 'selected' : ''}>${esc(fmtDate(b.imported_at))} · ${esc(b.file_name)}</option>`).join('');
    const mover = (list) => list.map((x) => ({ ...x }));
    body.innerHTML = `<div class="filters"><label class="hint" style="margin:0">Было: <select id="fl-from">${opt(S.flowFrom)}</select></label><label class="hint" style="margin:0">Стало: <select id="fl-to">${opt(S.flowTo)}</select></label></div>
      <div class="an-kpis">
        ${kpi('Собрано (оценка)', `<span class="down">${rub(r.collected)}</span>`, 'снижение долга у плательщиков')}
        ${kpi('Доля собранного', pct(r.collectionRate, 1), 'от долга на начало периода')}
        ${kpi('Приток нового долга', `<span class="up">${rub(r.inflow)}</span>`, 'новые должники + рост долга')}
        ${kpi('Чистое изменение', dsigned(r.net), r.net > 0 ? 'долг растёт быстрее, чем собирается' : 'собираем больше, чем копится')}</div>
      <div class="panel"><div class="panel-head"><h3>Водопад долга: ${esc(fmtDate(r.from.imported_at).slice(0, 10))} → ${esc(fmtDate(r.to.imported_at).slice(0, 10))}</h3><p>Красное — долг добавился, зелёное — уменьшился. «Собрано» определяется по снижению долга между выгрузками: платёжных данных в программе нет</p></div>${waterfallChart(r.steps)}${r.check ? '' : '<div class="alertbox warn">Сумма составляющих не сошлась с итогом — проверьте выбранные выгрузки.</div>'}</div>
      <div class="an-cols"><div class="panel"><div class="panel-head"><h3>Сильнее всех выросли</h3></div><div id="fl-up"></div></div><div class="panel"><div class="panel-head"><h3>Сильнее всех снизили долг</h3></div><div id="fl-down"></div></div></div>
      <div class="an-cols"><div class="panel"><div class="panel-head"><h3>Изменение по АО</h3></div>${deltaBars(r.byAo)}</div><div class="panel"><div class="panel-head"><h3>Изменение по поставщикам</h3></div>${deltaBars(r.bySupplier)}</div></div>`;
    const mcols = [{ key: 'consumer', label: 'Потребитель', html: (x) => xl('consumer', x.consumer_id, x.consumer) }, { key: 'ao', label: 'АО' }, { key: 'from', label: 'Было', num: true, html: (x) => money(x.from) }, { key: 'to', label: 'Стало', num: true, html: (x) => money(x.to) }, { key: 'delta', label: 'Δ', num: true, html: (x) => ui.dcell(x.delta) }];
    const small = (box, rows) => { box.innerHTML = `<div class="table-wrap"><table><thead><tr>${mcols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.label}</th>`).join('')}</tr></thead><tbody>${rows.map((x) => `<tr>${mcols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(x) : esc(x[c.key] ?? '')}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="5" class="empty-state">Нет</td></tr>'}</tbody></table></div>`; };
    small($('#fl-up'), mover(r.topGrowers)); small($('#fl-down'), mover(r.topPayers));
    $('#fl-from').onchange = () => { S.flowFrom = $('#fl-from').value; rFlow(body); };
    $('#fl-to').onchange = () => { S.flowTo = $('#fl-to').value; rFlow(body); };
    S.view = { title: 'Поток долга', header: ['Показатель', 'Значение, ₽', 'Должников'], rows: r.steps.map((s) => [s.title, s.value, s.count ?? '']).concat([['Собрано (оценка)', r.collected, ''], ['Приток нового долга', r.inflow, '']]) };
  }
  function deltaBars(items) {
    if (!items.length) return '<div class="hint" style="margin:0">Нет данных</div>';
    const max = Math.max(1, ...items.map((i) => Math.abs(i.delta)));
    return items.slice(0, 10).map((i) => { const w = Math.round((Math.abs(i.delta) / max) * 50); const bar = i.delta > 0 ? `<i style="left:50%;width:${w}%;background:#d9776c"></i>` : i.delta < 0 ? `<i style="right:50%;width:${w}%;background:#4fb585"></i>` : ''; return `<div class="dbar"><span class="nm" title="${esc(i.name)}">${esc(i.name)}</span><span class="track"><span class="mid"></span>${bar}</span><span class="v">${ui.dcell(i.delta)}</span></div>`; }).join('');
  }

  // ================= СВОДНЫЕ ТАБЛИЦЫ =================
  const PRESETS = [['АО × возраст долга', { rows: 'ao', cols: 'age', measure: 'total' }], ['Поставщик × претензия', { rows: 'supplier', cols: 'claim_state', measure: 'total' }], ['Услуги', { rows: 'service', cols: '', measure: 'total' }], ['Стадия × приоритет', { rows: 'stage', cols: 'level', measure: 'debtors' }], ['Месяц отправки × состояние', { rows: 'sent_month', cols: 'claim_state', measure: 'debtors' }], ['Размер долга × Email', { rows: 'size', cols: 'email', measure: 'debtors' }], ['Ответственные', { rows: 'assignee', cols: 'age', measure: 'total' }]];
  const fmtVal = (fmt, v) => (fmt === 'money' ? money(v) : fmt === 'pct' ? String(v.toFixed(1)).replace('.', ',') + ' %' : fmt === 'delta' ? ui.signed(v) : num(v));
  async function rPivot(body) {
    const m = S.meta, p = S.pivot;
    const sel = (id, list, cur, none) => `<select id="${id}">${none ? `<option value="">${none}</option>` : ''}${list.map((x) => `<option value="${x.id}" ${cur === x.id ? 'selected' : ''}>${esc(x.title)}</option>`).join('')}</select>`;
    const r = await run(() => uc.insPivot({ filter: flt(), spec: p })); if (!r) return;
    const max = Math.max(1, ...r.rows.flatMap((x) => x.cells.map(Math.abs)), 1);
    const heat = (v) => (p.cols ? `background:rgba(52,75,118,${Math.min(0.55, (Math.abs(v) / max) * 0.55).toFixed(2)});${Math.abs(v) / max > 0.35 ? 'color:#fff' : ''}` : '');
    const m2 = r.measure;
    body.innerHTML = `<div class="panel"><div class="piv-ctl">
        <label>Строки ${sel('pv-rows', m.dimensions, p.rows)}</label><label>Столбцы ${sel('pv-cols', m.dimensions.filter((d) => d.id !== p.rows), p.cols, '— нет —')}</label>
        <label>Показатель ${sel('pv-measure', m.measures, p.measure)}</label><label>Строк ${`<select id="pv-top">${[10, 15, 30, 60, 200].map((n) => `<option ${p.topN === n ? 'selected' : ''}>${n}</option>`).join('')}</select>`}</label></div>
        <div class="piv-presets">${PRESETS.map(([t], i) => `<button class="secondary small" data-pre="${i}">${esc(t)}</button>`).join('')}</div></div>
      <div class="panel"><div class="panel-head"><h3>${esc(m2.title)}: ${esc(r.rowTitle)}${r.colTitle ? ' × ' + esc(r.colTitle) : ''}</h3><p>Фактов (договоров): ${num(r.facts)}${r.hiddenRows ? ` · скрыто строк: ${r.hiddenRows} (увеличьте «Строк»)` : ''} · нажмите на название строки или ячейку — откроется список должников</p></div>
        <div class="table-wrap"><table class="piv"><thead><tr><th>${esc(r.rowTitle)}</th>${r.colKeys.map((c) => `<th class="num">${esc(c)}</th>`).join('')}<th class="num">Итого</th>${r.colKeys.length ? '' : '<th style="width:30%"></th>'}</tr></thead>
        <tbody>${r.rows.map((x, ri) => `<tr><td><a href="#" class="xlink" data-pr="${ri}">${esc(x.key)}</a></td>${x.cells.map((v, ci) => `<td class="num piv-cell" data-pr="${ri}" data-pc="${ci}" style="${heat(v)}">${v ? fmtVal(m2.fmt, v) : '·'}</td>`).join('')}<td class="num"><b>${fmtVal(m2.fmt, x.total)}</b>${m.measures && ['total', 'debt', 'penalty'].includes(m2.id) ? `<small>${pct(x.share, 1)}</small>` : ''}</td>${r.colKeys.length ? '' : `<td><span class="track" style="display:block;height:8px;background:#f1f3f8;border-radius:4px"><i style="display:block;height:100%;width:${Math.max(1, (Math.abs(x.total) / Math.max(1, ...r.rows.map((q) => Math.abs(q.total)))) * 100)}%;background:${C.navy};border-radius:4px"></i></span></td>`}</tr>`).join('') || `<tr><td colspan="${r.colKeys.length + 3}" class="empty-state">${NO_DATA}</td></tr>`}</tbody>
        ${r.rows.length ? `<tfoot><tr><td><b>Итого</b></td>${r.colTotals.map((v) => `<td class="num"><b>${fmtVal(m2.fmt, v)}</b></td>`).join('')}<td class="num"><b>${fmtVal(m2.fmt, r.grand)}</b></td>${r.colKeys.length ? '' : '<td></td>'}</tr></tfoot>` : ''}</table></div>
        ${['debtors', 'avg', 'avg_age', 'coverage', 'penalty_share'].includes(m2.id) ? '<div class="hint">Для показателей-отношений и числа должников «Итого» считается по всем данным, а не как сумма строк (один должник может попасть в несколько строк).</div>' : ''}</div>`;
    const set = (k) => (e) => { p[k] = k === 'topN' ? Number(e.target.value) : e.target.value; if (k === 'rows' && p.cols === p.rows) p.cols = ''; rPivot(body); };
    $('#pv-rows').onchange = set('rows'); $('#pv-cols').onchange = set('cols'); $('#pv-measure').onchange = set('measure'); $('#pv-top').onchange = set('topN');
    $$('[data-pre]', body).forEach((b) => (b.onclick = () => { Object.assign(p, PRESETS[Number(b.dataset.pre)][1]); rPivot(body); }));
    $$('a[data-pr]', body).forEach((a) => (a.onclick = (e) => { e.preventDefault(); drill(`${r.rowTitle}: ${r.rows[Number(a.dataset.pr)].key}`, { rows: p.rows, rowKey: r.rows[Number(a.dataset.pr)].key }); }));
    $$('td[data-pc]', body).forEach((td) => (td.onclick = () => { const x = r.rows[Number(td.dataset.pr)], c = r.colKeys[Number(td.dataset.pc)]; drill(`${x.key} · ${c}`, { rows: p.rows, rowKey: x.key, cols: p.cols, colKey: c }); }));
    S.view = { title: `${m2.title} — ${r.rowTitle}${r.colTitle ? ' × ' + r.colTitle : ''}`, header: [r.rowTitle, ...r.colKeys, 'Итого'], rows: r.rows.map((x) => [x.key, ...x.cells, x.total]).concat(r.rows.length ? [['Итого', ...r.colTotals, r.grand]] : []) };
  }

  // ================= ПРОГНОЗ =================
  async function rForecast(body) {
    const f = await run(() => uc.insForecast({ ...flt(), horizon: S.horizon })); if (!f) return;
    if (!f.ok) { body.innerHTML = empty('Для прогноза нужно минимум две загрузки реестра (лучше — от четырёх). Каждая загрузка сохраняет снимок долга; чем длиннее история, тем точнее прогноз.'); return; }
    const fc = f.forecast, last = f.last, end = fc.forecast[fc.forecast.length - 1], p = f.pipeline;
    const dirTxt = { up: 'рост', down: 'снижение', flat: 'без существенных изменений' }[fc.direction];
    const conf = { high: 'высокая', mid: 'средняя', low: 'низкая (мало выгрузок)' }[fc.confidence];
    body.innerHTML = `<div class="filters"><label class="hint" style="margin:0">Горизонт: <select id="fc-h">${[3, 6, 12].map((n) => `<option value="${n}" ${S.horizon === n ? 'selected' : ''}>${n} шагов</option>`).join('')}</select></label><span class="hint" style="margin:0">шаг ≈ ${fc.stepDays} дн. (медианный интервал между вашими выгрузками)</span></div>
      <div class="an-kpis">
        ${kpi('Сейчас', rub(last.y), `на ${esc(last.date.split('-').reverse().join('.'))} · должников ${num(last.debtors)}`)}
        ${kpi(`Через ${S.horizon} шагов`, rub(end.y), `коридор ${short(end.lo)} – ${short(end.hi)} ₽ · ${esc(end.date.split('-').reverse().join('.'))}`, fc.direction === 'up' ? 'warnk' : '')}
        ${kpi('Тренд за 30 дней', dsigned(fc.slope30), `${dirTxt} · надёжность: ${conf}`)}
        ${kpi('Должников к концу', f.debtors.ok ? num(f.debtors.forecast[f.debtors.forecast.length - 1].y) : '—', f.debtors.ok ? `сейчас ${num(last.debtors)}` : '')}</div>
      <div class="panel"><div class="panel-head"><h3>Прогноз долга</h3><p>Метод: ${esc(fc.method)}; коридор расширяется с горизонтом. Это статистическая экстраполяция прошлого, а не обещание: она не знает о будущих кампаниях и платежах</p></div>${forecastChart(f.points, fc, S.horizon)}</div>
      ${p ? `<div class="panel"><div class="panel-head"><h3>Что дадут уже направленные претензии</h3><p>Претензии, по которым результат ещё не виден, × исторический эффект за 30 дней</p></div>
        <div class="an-kpis" style="margin-bottom:0">${kpi('Ждут оценки', num(p.pendingClaims), 'претензий без выгрузки после срока')}${kpi('Их сумма', rub(p.pendingSum), 'долг на момент отправки')}${kpi('Исторический эффект', p.historicalRate === null ? '—' : pct(p.historicalRate, 1), `оценено претензий: ${num(p.evaluated)}`)}${kpi('Ожидаемый возврат', p.expected === null ? '—' : `<span class="down">${rub(p.expected)}</span>`, p.expected === null ? 'нет оценённых претензий' : 'оценка по средней эффективности')}</div></div>` : ''}
      <div class="panel"><div id="fc-table"></div></div>`;
    $('#fc-h').onchange = () => { S.horizon = Number($('#fc-h').value); rForecast(body); };
    table($('#fc-table'), 'Прогноз долга', [{ key: 'date', label: 'Дата', html: (x) => esc(x.date.split('-').reverse().join('.')), exp: (x) => x.date.split('-').reverse().join('.') }, { key: 'y', label: 'Прогноз, ₽', num: true, html: (x) => money(x.y) }, { key: 'lo', label: 'Нижняя граница', num: true, html: (x) => money(x.lo) }, { key: 'hi', label: 'Верхняя граница', num: true, html: (x) => money(x.hi) }], fc.forecast, { sortKey: 'date', dir: 'asc' });
  }

  // ================= РЕЙТИНГИ =================
  const riskBar = (r) => `<span class="riskbar"><i style="width:${r}%;background:${r < 34 ? C.green : r < 67 ? C.amber : C.red}"></i></span> <b>${r}</b>`;
  async function rRank(body) {
    const by = S.by;
    const r = await run(() => uc.insScorecard({ filter: flt(), by })); if (!r) return;
    const tabs = [['supplier', 'Поставщики'], ['ao', 'АО'], ['assignee', 'Ответственные'], ['template', 'Бланки претензий']];
    body.innerHTML = `<div class="ao-tabs">${tabs.map(([k, t]) => `<button type="button" class="ao-tab ${by === k ? 'active' : ''}" data-by="${k}">${t}</button>`).join('')}</div><div class="hint" style="margin:0 0 10px">${esc(r.note)}</div><div class="panel"><div id="rk-table"></div></div>`;
    $$('[data-by]', body).forEach((b) => (b.onclick = () => { S.by = b.dataset.by; rRank(body); }));
    let cols;
    if (by === 'template') cols = [
      { key: 'name', label: 'Бланк', html: (x) => `<b>${esc(x.name)}</b>` }, { key: 'claims', label: 'Претензий', num: true }, { key: 'evaluated', label: 'Оценено', num: true }, { key: 'paid', label: 'Погашено полностью', num: true }, { key: 'paidShare', label: '% погашений', num: true, html: (x) => pct(x.paidShare), exp: (x) => (x.paidShare === null ? '' : Math.round(x.paidShare * 1000) / 10), sort: (x) => x.paidShare ?? -1 },
      { key: 'recovered', label: 'Снижение долга, ₽', num: true, html: (x) => money(x.recovered) }, { key: 'rate', label: 'Эффект', num: true, html: (x) => pct(x.rate, 1), exp: (x) => (x.rate === null ? '' : Math.round(x.rate * 1000) / 10), sort: (x) => x.rate ?? -1 }];
    else if (by === 'assignee') cols = [
      { key: 'name', label: 'Ответственный', html: (x) => `<b>${esc(x.name)}</b>` }, { key: 'debtors', label: 'Дел', num: true }, { key: 'total', label: 'Долг в работе, ₽', num: true, html: (x) => money(x.total) }, { key: 'avgScore', label: 'Ср. приоритет', num: true },
      { key: 'overdueTasks', label: 'Просрочено задач', num: true, html: (x) => (x.overdueTasks ? `<span class="down" style="color:#c2564a">${x.overdueTasks}</span>` : '0') }, { key: 'contacts30', label: 'Контактов за 30 дн.', num: true }, { key: 'tasksDone30', label: 'Задач выполнено за 30 дн.', num: true },
      { key: 'collected30', label: 'Собрано за 30 дн., ₽', num: true, html: (x) => money(x.collected30) }, { key: 'promiseRate', label: 'Обещания выполнены', num: true, html: (x) => pct(x.promiseRate), sort: (x) => x.promiseRate ?? -1, exp: (x) => (x.promiseRate === null ? '' : Math.round(x.promiseRate * 100)) }];
    else cols = [
      { key: 'name', label: by === 'ao' ? 'АО' : 'Поставщик', html: (x) => (x.id ? xl('supplier', x.id, x.name) : `<b>${esc(x.name)}</b>`), exp: (x) => x.name }, { key: 'total', label: 'Долг + пени, ₽', num: true, html: (x) => money(x.total) }, { key: 'share', label: 'Доля', num: true, html: (x) => pct(x.share, 1), exp: (x) => Math.round(x.share * 1000) / 10 },
      { key: 'debtors', label: 'Должников', num: true }, { key: 'avgAge', label: 'Возраст, дн.', num: true }, { key: 'overYear', label: 'Старше года', num: true, html: (x) => pct(x.overYear), exp: (x) => Math.round(x.overYear * 100) }, { key: 'coverage', label: 'Охват претензиями', num: true, html: (x) => pct(x.coverage), exp: (x) => Math.round(x.coverage * 100) },
      { key: 'delta', label: 'Δ с прошлой выгрузки', num: true, html: (x) => (x.delta === null ? '—' : ui.dcell(x.delta)), sort: (x) => x.delta ?? 0 }, { key: 'recoveryRate', label: 'Эффект претензий', num: true, html: (x) => pct(x.recoveryRate, 1), sort: (x) => x.recoveryRate ?? -1, exp: (x) => (x.recoveryRate === null ? '' : Math.round(x.recoveryRate * 1000) / 10) },
      { key: 'risk', label: 'Индекс риска', html: (x) => riskBar(x.risk), exp: (x) => x.risk }];
    table($('#rk-table'), `Рейтинг — ${tabs.find((t) => t[0] === by)[1]}`, cols, r.rows, { sortKey: by === 'template' ? 'claims' : by === 'assignee' ? 'total' : 'risk', dir: 'desc' });
  }

  // ================= АНОМАЛИИ =================
  const ANOM = { growth: 'Аномальный рост долга', penalty_only: 'Пени без долга', penalty_gt_debt: 'Пени больше долга', penalty_ratio: 'Высокая доля пеней', new_big: 'Крупный новый должник', grew_after_claim: 'Рост после претензии', no_email_big: 'Крупный долг без Email', no_period: 'Нет периода' };
  const SEVN = { high: 'Высокая', med: 'Средняя', low: 'Низкая' };
  async function rAnom(body) {
    const r = await run(() => uc.insAnomalies(flt())); if (!r) return;
    if (!r.count) { body.innerHTML = empty('Аномалий не найдено: резких скачков, подозрительных пеней и проблем с данными нет.'); return; }
    body.innerHTML = `<div class="hint" style="margin:0 0 10px">Автоматическая проверка данных: резкий рост долга (робастная статистика по медиане), подозрительные пени, крупные новые должники, рост после претензии и пробелы в данных. Это повод проверить запись, а не вывод об ошибке.</div>
      <div class="chips">${Object.entries(r.byType).map(([k, n]) => `<button type="button" class="chip ${S.anomType === k ? 'on' : ''}" data-at="${k}">${esc(ANOM[k] || k)} <b>${n}</b></button>`).join('')}</div><div class="panel"><div id="an-tbl"></div></div>`;
    $$('[data-at]', body).forEach((b) => (b.onclick = () => { S.anomType = S.anomType === b.dataset.at ? '' : b.dataset.at; rAnom(body); }));
    const rows = r.items.filter((x) => !S.anomType || x.type === S.anomType);
    table($('#an-tbl'), 'Аномалии', [{ key: 'severity', label: 'Важность', html: (x) => `<span class="tag ${x.severity === 'high' ? 'err' : x.severity === 'med' ? 'warn' : ''}">${SEVN[x.severity]}</span>`, exp: (x) => SEVN[x.severity], sort: (x) => ({ high: 0, med: 1, low: 2 })[x.severity] }, { key: 'type', label: 'Тип', html: (x) => esc(ANOM[x.type] || x.type), exp: (x) => ANOM[x.type] || x.type },
      { key: 'consumer', label: 'Потребитель', html: (x) => xl('consumer', x.consumer_id, x.consumer), exp: (x) => x.consumer }, { key: 'message', label: 'Что обнаружено' }, { key: 'value', label: 'Сумма, ₽', num: true, html: (x) => money(x.value) }], rows, { sortKey: 'severity', dir: 'asc' });
  }

  // ================= КОГОРТЫ =================
  async function rCohort(body) {
    const r = await run(() => uc.insCohorts(flt())); if (!r) return;
    if (!r.rows.length) { body.innerHTML = empty('Направленных претензий пока нет — когорты строятся по месяцу отправки.'); return; }
    const cell = (x) => (x.rate === null ? '<span class="muted">ждёт</span>' : `<span class="heat" style="background:rgba(79,181,133,${Math.min(0.6, x.rate * 1.5).toFixed(2)})">${pct(x.rate, 1)}</span><small>оценено: ${x.evaluated}</small>`);
    body.innerHTML = `<div class="hint" style="margin:0 0 10px">Когорта — претензии, отправленные в один месяц. Показано, какая доля долга вернулась через 30 / 60 / 90 дней по ближайшей выгрузке после срока. «Ждёт» — выгрузки после срока ещё не было.</div>
      <div class="panel"><div class="table-wrap"><table><thead><tr><th>Месяц отправки</th><th class="num">Претензий</th><th class="num">Сумма до отправки</th>${r.wins.map((w) => `<th class="num">Возврат за ${w} дн.</th>`).join('')}</tr></thead><tbody>${r.rows.map((x) => `<tr><td><b>${esc(x.month.split('-').reverse().join('.'))}</b></td><td class="num">${x.claims}</td><td class="num">${money(x.sum)}</td>${x.rates.map((q) => `<td class="num">${cell(q)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></div>`;
    S.view = { title: 'Когорты претензий', header: ['Месяц', 'Претензий', 'Сумма', ...r.wins.map((w) => `Возврат за ${w} дн., %`)], rows: r.rows.map((x) => [x.month, x.claims, x.sum, ...x.rates.map((q) => (q.rate === null ? '' : Math.round(q.rate * 1000) / 10))]) };
  }

  // ================= «Что делать сегодня» на странице «Обзор» =================
  async function renderHome() {
    const box = $('#home-actions'); if (!box) return;
    const acts = await run(() => uc.insActions({}));
    if (!acts || !acts.length) { box.innerHTML = ''; return; }
    const top = acts.slice(0, 4);
    box.innerHTML = `<div class="panel" style="margin-bottom:16px"><div class="panel-head" style="display:flex;justify-content:space-between;align-items:center"><div><h3>Что делать сегодня</h3><p>Подсказки по всем модулям: претензии, Outlook, CRM, динамика долга</p></div><button class="secondary small" id="ha-all">Все рекомендации (${acts.length}) →</button></div>
      ${top.map((a) => `<div class="h-act"><span class="sev ${a.severity}"></span><span class="grow"><b>${esc(a.title)}</b><small style="display:block;color:#8a91a0">${num(a.count)} должн. · ${short(a.amount)} ₽</small></span>${a.target ? `<button class="primary small" data-ha="${a.id}">${esc(a.cta)} →</button>` : ''}</div>`).join('')}</div>`;
    $('#ha-all').onclick = () => go('studio', { tab: 'actions' });
    $$('[data-ha]', box).forEach((b) => (b.onclick = async () => { const a = acts.find((x) => x.id === b.dataset.ha); if (a.target.ctx && a.target.ctx.sync) { const r = await run(() => uc.crmSync()); if (r) toast(`Дел открыто: ${r.opened}`); go('crm', {}); } else go(a.target.view, a.target.ctx || {}); }));
  }

  ui.registerView('studio', 'Аналитический центр', load);
  window.ucStudio = { renderHome };
  renderHome();
})();
