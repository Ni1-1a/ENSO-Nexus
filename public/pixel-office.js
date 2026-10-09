'use strict';
/**
 * Пиксельный офис — логика страницы (ТЗ 08.10.2026). Страница тонкая: всё
 * состояние на сервере, здесь — здание на холсте (pixel-office-scene.js),
 * карточка агента с четырьмя вкладками, чат в двух режимах, директор, лента
 * и поиск. Ответы чата приходят потоком событий (SSE через fetch).
 *
 * Режим «Справка» — по умолчанию, без побочных эффектов; «Запуск» стартует
 * настоящего агента только по явному нажатию и показывает рамку и плашку.
 */
(function () {
  const $ = (id) => document.getElementById(id);
  // страница живёт на скрытом пути (OFFICE_PATH); открытая как статический файл — зовёт путь по умолчанию
  const BASE = /\.html$/.test(location.pathname) ? '/office' : (location.pathname.replace(/\/+$/, '') || '/office');
  const API = `${BASE}/api`;
  const POLL_MS = 5000;
  const STATE_RU = { free: 'свободен', working: 'работает', error: 'ошибка последнего запуска', new: 'новый', removed: 'удалён из источника', disabled: 'отключён' };
  const STATUS_RU = { running: 'выполняется', done: 'готово', failed: 'ошибка', stopped: 'прервано' };
  const ORIGIN_RU = { office: 'офис', 'claude-code': 'Claude Code', platform: 'платформа' };
  const SOURCE_RU = { 'claude-code': 'файл агента Claude Code', 'claude-code-session': 'сессии Claude Code в репозитории', platform: 'платформа', director: 'платформа (директор)', builtin: 'встроенный агент Claude Code' };
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const state = {
    floors: [], agents: new Map(), feed: [], limits: null, models: [], defaultModel: '', runner: false, machine: '',
    agent: null, tab: 'overview', mode: 'help', helpHistory: new Map(), runSession: new Map(), streaming: null, runId: null,
    directorHistory: [], pollTimer: null, lastFocus: null, targetFloor: null,
  };
  let scene = null;

  /* ---------- помощники ---------- */

  function h(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined) continue;
      node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  let toastTimer = null;
  /** Тост; ошибка не исчезает сама — закрывается нажатием (AX-8). */
  function toast(text, type = 'info') {
    const el = $('toast');
    el.textContent = type === 'error' ? `${text} Закрыть — нажатием или клавишей Esc.` : text;
    el.dataset.type = type;
    el.hidden = false;
    el.tabIndex = type === 'error' ? 0 : -1;
    clearTimeout(toastTimer);
    if (type !== 'error') toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function fmtDuration(ms) {
    if (ms === null || ms === undefined) return '';
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s} с`;
    const m = Math.floor(s / 60);
    return m < 60 ? `${m} мин ${s % 60} с` : `${Math.floor(m / 60)} ч ${m % 60} мин`;
  }
  const fmtNum = (n) => Number(n || 0).toLocaleString('ru-RU');

  const KEY_STORE = 'enso-office-access';
  let accessKey = '';
  try { accessKey = localStorage.getItem(KEY_STORE) || ''; } catch { accessKey = ''; }
  const accessHeaders = () => (accessKey ? { 'X-Office-Access': accessKey } : {});

  /** Сервер попросил ключ доступа: форма показывается один раз, ключ хранится в браузере. */
  let keyWaiters = null;
  function askKey(message) {
    const form = $('po-key');
    const errEl = $('po-key-error');
    form.hidden = false;
    if (message) { errEl.textContent = message; errEl.hidden = false; }
    $('po-key-input').focus();
    if (keyWaiters) return keyWaiters;
    keyWaiters = new Promise((resolve) => {
      form.addEventListener('submit', function onSubmit(e) {
        e.preventDefault();
        const value = $('po-key-input').value.trim();
        if (!value) { errEl.textContent = 'Введите ключ.'; errEl.hidden = false; return; }
        accessKey = value;
        try { localStorage.setItem(KEY_STORE, value); } catch { /* приватный режим */ }
        form.removeEventListener('submit', onSubmit);
        form.hidden = true;
        errEl.hidden = true;
        keyWaiters = null;
        resolve(value);
      });
    });
    return keyWaiters;
  }

  const NETWORK_DOWN = 'Сервер не отвечает. Повторите через минуту';
  async function fetchOrDown(url, init) {
    try { return await fetch(url, init); } catch (err) { if (err && err.name === 'AbortError') throw err; throw new Error(NETWORK_DOWN); }
  }

  async function api(path, opts = {}, retry = true) {
    const res = await fetchOrDown(`${API}${path}`, { ...opts, headers: { 'Content-Type': 'application/json', ...accessHeaders(), ...(opts.headers || {}) }, cache: 'no-store' });
    let body = null;
    try { body = await res.json(); } catch { body = {}; }
    if (res.status === 401 && body.needKey && retry) {
      await askKey(accessKey ? 'Ключ не подошёл — проверьте и введите снова.' : '');
      return api(path, opts, false);
    }
    // ответ API всегда несёт ok: true; тело с error без ok — тоже отказ
    if (!res.ok || (body && body.error && body.ok !== true)) {
      const err = new Error(body.error || `Сервер ответил ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /** POST с ответом-потоком событий: onEvent(name, data); отмена — signal. */
  async function streamPost(path, body, onEvent, signal) {
    const res = await fetchOrDown(`${API}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...accessHeaders() }, body: JSON.stringify(body), signal });
    if (!res.ok) {
      let data = {};
      try { data = await res.json(); } catch { data = {}; }
      if (res.status === 401 && data.needKey) { await askKey(accessKey ? 'Ключ не подошёл — проверьте и введите снова.' : ''); return streamPost(path, body, onEvent, signal); }
      const err = new Error(data.error || `Сервер ответил ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const event = /^event: (.+)$/m.exec(block);
        const data = /^data: (.+)$/m.exec(block);
        if (!event || !data) continue;
        let parsed = null;
        try { parsed = JSON.parse(data[1]); } catch { parsed = null; }
        if (parsed) onEvent(event[1], parsed);
      }
    }
  }

  function floorName(n) {
    const f = state.floors.find((x) => x.n === Number(n));
    return f ? f.name : `Этаж ${n}`;
  }
  function floorLabel(n) { return Number(n) === 0 ? 'Холл' : `Этаж ${n} · ${floorName(n)}`; }

  function miniCanvas(agentId, agentState, size = 24) {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    c.style.width = `${size}px`; c.style.height = `${size}px`;
    window.PixelSprites.drawPortrait(c, window.PixelSprites.character(agentId), { state: agentState });
    c.setAttribute('aria-hidden', 'true');
    return c;
  }

  /* ---------- здание ---------- */

  async function loadFloors({ quiet = false } = {}) {
    try {
      const body = await api('/floors');
      state.floors = body.floors;
      state.feed = body.feed || [];
      state.limits = body.limits;
      state.runner = !!body.runner;
      state.machine = body.machine;
      state.agents = new Map();
      for (const f of body.floors) for (const a of f.agents) state.agents.set(a.id, a);
      scene.setData({ floors: body.floors, directorState: 'free' });
      $('po-loading').hidden = true;
      $('po-error').hidden = true;
      renderFloorChips();
      renderFeed();
      if (state.agent && state.agents.has(state.agent.id)) {
        const fresh = state.agents.get(state.agent.id);
        if (fresh.state !== state.agent.state || (fresh.lastRun && (!state.agent.lastRun || fresh.lastRun.id !== state.agent.lastRun.id))) {
          state.agent = { ...state.agent, ...fresh };
          renderCardHead();
        }
      }
    } catch (err) {
      $('po-loading').hidden = true;
      if (!quiet || !state.floors.length) {
        const why = err.message.replace(/\.$/, '');
        $('po-error').textContent = /Повторите через минуту/.test(why) ? `Здание не загрузилось: сервер не отвечает — повторите через минуту.` : `Здание не загрузилось: ${why.charAt(0).toLowerCase()}${why.slice(1)} — обновите страницу или повторите позже.`;
        $('po-error').hidden = false;
      }
    }
  }

  function setLiftButtons() {
    for (const btn of document.querySelectorAll('.po-lift-btn')) {
      const n = btn.dataset.floor;
      const current = scene.view === 'floor' ? String(scene.floor) : 'facade';
      btn.setAttribute('aria-current', (n !== undefined ? n === current : current === 'facade') ? 'true' : 'false');
    }
  }

  function goToFloor(n, { animate = true } = {}) {
    state.targetFloor = Number(n);
    scene.goToFloor(Number(n), { animate });
    const f = state.floors.find((x) => x.n === Number(n));
    $('po-h1').textContent = floorLabel(n);
    $('po-sub').textContent = f ? f.who : '';
    setLiftButtons();
    renderFloorChips();
  }

  function showFacade() {
    state.targetFloor = null;
    scene.showFacade();
    $('po-h1').textContent = 'Офисное здание';
    $('po-sub').textContent = 'Все агенты, которых вы создали, — на своих этажах. Выберите этаж лифтом или клавишами 1–5, Esc — назад к фасаду.';
    setLiftButtons();
    renderFloorChips();
  }

  function renderFloorChips() {
    const box = $('po-floor-list');
    box.replaceChildren();
    const empty = $('po-empty');
    // фишки показывают целевой этаж сразу, не дожидаясь конца анимации лифта
    const current = state.targetFloor !== null && state.targetFloor !== undefined ? state.targetFloor : (scene.view === 'floor' ? scene.floor : null);
    if (current === null) { empty.hidden = true; return; }
    const floor = state.floors.find((f) => f.n === current);
    const agents = floor ? floor.agents : [];
    empty.hidden = agents.length > 0 || current === 0;
    if (current === 0) {
      box.append(h('button', { class: 'po-chip', type: 'button', onclick: openDirector }, miniCanvas('director', 'free', 20), 'Директор здания', h('span', { class: 'po-chip-state', text: 'в холле' })));
      // встроенные агенты Claude Code сидят в холле рядом с директором
      for (const a of agents.filter((x) => x.source !== 'director')) {
        box.append(h('button', {
          class: 'po-chip', type: 'button', 'data-state': a.state, 'aria-pressed': state.agent && state.agent.id === a.id ? 'true' : 'false',
          title: `${a.purpose || a.name} · встроен в Claude Code`, onclick: () => openCard(a.id),
        }, miniCanvas(a.id, a.state, 20), a.name, h('span', { class: 'po-chip-state', text: STATE_RU[a.state] || a.state })));
      }
      return;
    }
    for (const a of agents) {
      box.append(h('button', {
        class: 'po-chip', type: 'button', 'data-state': a.state, 'aria-pressed': state.agent && state.agent.id === a.id ? 'true' : 'false',
        title: `${a.purpose || a.name} · ${a.model}`, onclick: () => openCard(a.id),
      }, miniCanvas(a.id, a.state, 20), a.name, h('span', { class: 'po-chip-state', text: STATE_RU[a.state] || a.state })));
    }
  }

  function renderFeed() {
    const list = $('po-feed');
    list.replaceChildren();
    $('po-feed-empty').hidden = state.feed.length > 0;
    for (const r of state.feed) {
      const agent = state.agents.get(r.agentId);
      list.append(h('li', { class: 'po-feed-item', role: 'button', tabindex: '0',
        onclick: () => openCard(r.agentId, 'journal'),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCard(r.agentId, 'journal'); } } },
      miniCanvas(r.agentId, agent ? agent.state : 'free'),
      h('div', null,
        h('b', { text: agent ? agent.name : 'агент вне реестра' }),
        h('span', { class: 'po-status', 'data-status': r.status, text: STATUS_RU[r.status] || r.status }), ' ',
        h('span', { class: 'po-feed-meta', text: `${fmtDate(r.startedAt)} · ${ORIGIN_RU[r.origin] || r.origin}` }),
        h('div', { text: r.gist || r.request.slice(0, 120) }))));
    }
  }

  /* ---------- подсказка при наведении ---------- */

  function onHover(hit, e) {
    const tip = $('po-tip');
    if (!hit || !e || hit.kind === 'floor' || hit.kind === 'lift') { tip.hidden = true; return; }
    const wrap = $('po-canvas-wrap');
    const rect = wrap.getBoundingClientRect();
    tip.replaceChildren();
    if (hit.kind === 'agent') {
      const a = hit.agent;
      tip.append(h('b', { text: a.name }), h('span', { text: a.purpose || '' }), h('br'), h('span', { class: 'po-tip-model', text: `${STATE_RU[a.state] || a.state} · ${a.source === 'builtin' ? 'нейросеть сессии' : a.model}` }));
    } else {
      tip.append(h('b', { text: 'Директор здания' }), h('span', { text: 'Подскажет, к кому идти' }));
    }
    tip.hidden = false;
    const x = Math.min(e.clientX - rect.left + wrap.scrollLeft + 14, wrap.scrollWidth - tip.offsetWidth - 8);
    const y = Math.max(4, e.clientY - rect.top - tip.offsetHeight - 10);
    tip.style.left = `${Math.max(4, x)}px`;
    tip.style.top = `${y}px`;
  }

  function onClick(hit) {
    if (hit.kind === 'agent') openCard(hit.agent.id);
    else if (hit.kind === 'director') openDirector();
    else if (hit.kind === 'floor') { if (scene.view === 'facade') goToFloor(hit.floor); }
  }

  /* ---------- карточка ---------- */

  function openPanel(panel) {
    state.lastFocus = document.activeElement;
    panel.hidden = false;
    $('po-scrim').hidden = false;
    const close = panel.querySelector('.po-close');
    if (close) close.focus();
  }
  function closePanels() {
    const wasOpen = !$('po-card').hidden || !$('po-director').hidden;
    $('po-card').hidden = true;
    $('po-director').hidden = true;
    $('po-scrim').hidden = true;
    if (wasOpen && state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
    state.agent = null;
    renderFloorChips();
  }

  async function openCard(id, tab = 'overview') {
    $('po-card-error').hidden = true;
    $('po-director').hidden = true;
    const known = state.agents.get(id);
    // панель открывается сразу: имя из реестра здания, остальное — «загружается» (UI-12)
    $('po-card-name').textContent = known ? known.name : 'Агент';
    $('po-card-purpose').textContent = known ? (known.purpose || '') : '';
    $('po-card-loading').hidden = false;
    $('po-card').setAttribute('aria-busy', 'true');
    if ($('po-card').hidden) openPanel($('po-card'));
    try {
      const body = await api(`/agents/${encodeURIComponent(id)}`);
      state.agent = body.agent;
      state.agent.runAvailability = body.run;
      if (state.models.length === 0) await loadModels();
      renderCard();
      setTab(tab);
      renderFloorChips();
    } catch (err) {
      $('po-card-error').textContent = `Карточка не загрузилась: ${err.message}. Закройте панель и откройте агента снова.`;
      $('po-card-error').hidden = false;
    } finally {
      $('po-card-loading').hidden = true;
      $('po-card').removeAttribute('aria-busy');
    }
  }

  function renderCardHead() {
    const a = state.agent;
    $('po-card-name').textContent = a.name;
    $('po-card-purpose').textContent = a.purpose || '';
    $('po-card-floor').textContent = floorLabel(a.floor) + (a.floorConfirmed ? '' : ' (этаж не подтверждён)');
    $('po-card-state').textContent = STATE_RU[a.state] || a.state;
    $('po-card-model').textContent = a.source === 'builtin' ? 'нейросеть сессии' : a.model;
    window.PixelSprites.drawPortrait($('po-portrait'), window.PixelSprites.character(a.id), { state: a.state });
    const run = a.runAvailability || { ok: false, reason: '' };
    const runBtn = $('po-act-run');
    runBtn.disabled = !run.ok;
    const note = $('po-run-note');
    note.textContent = run.ok ? '' : `Запуск недоступен: ${run.reason}`;
    note.hidden = run.ok;
    $('po-act-hide').hidden = a.source === 'director';
    $('po-act-hide').textContent = a.hidden ? 'Вернуть в офис' : 'Скрыть из офиса';
    $('po-act-hide').classList.toggle('btn-danger', !a.hidden);
    $('po-act-hide').classList.toggle('btn-quiet', !!a.hidden);
    $('po-act-move').hidden = a.source === 'director' || a.source === 'builtin';
  }

  function renderCard() {
    const a = state.agent;
    renderCardHead();
    // обзор
    $('po-ov-description').textContent = a.description || '—';
    $('po-ov-floor').textContent = `${floorLabel(a.floor)} — ${a.floorReason}`;
    $('po-ov-state').textContent = `${STATE_RU[a.state] || a.state}${a.status === 'removed' ? ' — файл пропал из источника, журнал сохранён' : ''}`;
    $('po-ov-source').textContent = `${SOURCE_RU[a.source] || a.source}${a.machine && a.machine !== 'platform' ? ` на машине «${a.machine}»` : ''}: ${a.sourcePath || '—'}`;
    $('po-ov-created').textContent = `${fmtDate(a.createdAt)}${a.modifiedAt ? ` · изменён ${fmtDate(a.modifiedAt)}` : ''}`;
    $('po-ov-lastrun').textContent = a.lastRun ? `${fmtDate(a.lastRun.startedAt)} · ${STATUS_RU[a.lastRun.status] || a.lastRun.status} · ${a.lastRun.model || ''}` : 'запусков ещё не было';
    renderModelSelect();
    $('po-purpose').value = a.purpose || '';
    $('po-notes').value = a.notes || '';
    $('po-save-note').textContent = '';
    // навыки
    const skills = $('po-skills');
    skills.replaceChildren();
    $('po-skills-empty').hidden = a.skills.length > 0;
    for (const s of a.skills) skills.append(h('li', null, h('b', { text: s.name }), s.description ? ` — ${s.description}` : '', s.path ? h('span', { class: 'po-skill-kind', text: ` · ${s.path}` }) : null));
    const repoSkills = $('po-repo-skills');
    repoSkills.replaceChildren();
    $('po-repo-skills-empty').hidden = a.repoSkills.length > 0;
    for (const s of a.repoSkills) repoSkills.append(h('li', null, h('span', { class: 'po-skill-kind', text: s.kind === 'command' ? 'команда ' : 'навык ' }), h('b', { text: s.name }), s.description ? ` — ${s.description}` : ''));
    $('po-tools').textContent = a.tools.length ? `Инструменты: ${a.tools.join(', ')}${a.disallowedTools.length ? `. Запрещены: ${a.disallowedTools.join(', ')}` : ''}` : 'Инструменты: все инструменты Claude Code';
    $('po-mcp').textContent = a.mcp.length ? `MCP: ${a.mcp.join(', ')}` : 'MCP: не подключены';
    $('po-prompt').textContent = a.systemPrompt || 'Промт в источнике пуст.';
    // чат: история своя у каждого агента
    renderChatLog();
    setMode('help');
    $('po-chat-input').value = '';
  }

  async function loadModels() {
    const body = await api('/models');
    state.models = body.models;
    state.defaultModel = body.defaultModel;
  }

  function renderModelSelect() {
    const a = state.agent;
    const sel = $('po-model');
    sel.replaceChildren();
    for (const m of state.models) sel.append(h('option', { value: m.id, text: `${m.label} — ${m.hint}` }));
    if (!state.models.some((m) => m.id === a.model)) sel.append(h('option', { value: a.model, text: a.model }));
    sel.value = a.model;
    const note = $('po-model-note');
    // у встроенного агента нейросеть задаёт сессия Claude Code — из офиса не меняется
    sel.disabled = a.source === 'builtin';
    if (a.source === 'builtin') { sel.replaceChildren(h('option', { value: '', text: 'Как у сессии Claude Code' })); note.textContent = 'Встроенный агент работает на нейросети той сессии Claude Code, из которой его вызвали. Фактическая модель видна в журнале.'; $('po-model-reset').hidden = true; $('po-model-write').hidden = true; $('po-model-pending').hidden = true; return; }
    $('po-model-reset').hidden = false;
    if (a.modelOverride) note.textContent = `Переопределено в офисе; в файле агента: ${a.modelOwn || 'не указана'}. Действует со следующего запуска.`;
    else if (a.modelOwn) note.textContent = `Из файла агента (${a.modelRaw}).`;
    else note.textContent = `Модель в источнике не указана — действует умолчание офиса (${state.defaultModel}).`;
    $('po-model-reset').disabled = !a.modelOverride;
    $('po-model-write').hidden = a.source !== 'claude-code';
    const pending = $('po-model-pending');
    pending.hidden = !a.pendingFileModel;
    pending.textContent = a.pendingFileModel ? `Запись «${a.pendingFileModel}» в файл агента ждёт сканер машины «${a.machine}» (до 10 минут).` : '';
    const hist = $('po-model-history');
    hist.replaceChildren();
    if (!a.modelHistory.length) hist.append(h('li', { text: 'Смен ещё не было.' }));
    for (const x of a.modelHistory) hist.append(h('li', { text: `${fmtDate(x.changedAt)}: ${x.fromModel || '—'} → ${x.toModel}${x.source === 'file' ? ' (записано в файл)' : x.source === 'reset' ? ' (сброс)' : ''}` }));
  }

  async function changeModel(model) {
    try {
      const body = await api(`/agents/${encodeURIComponent(state.agent.id)}`, { method: 'PATCH', body: JSON.stringify({ model }) });
      state.agent = { ...body.agent, runAvailability: state.agent.runAvailability };
      renderCardHead();
      renderModelSelect();
      toast(model ? 'Модель сменится со следующего запуска' : 'Модель из источника возвращена');
      loadFloors({ quiet: true });
    } catch (err) { toast(err.message, 'error'); }
  }

  async function writeModel() {
    try {
      const body = await api(`/agents/${encodeURIComponent(state.agent.id)}/write-model`, { method: 'POST' });
      state.agent = { ...body.agent, runAvailability: state.agent.runAvailability };
      renderModelSelect();
      toast(body.written ? 'Модель записана в файл агента' : `Запись ждёт сканер машины «${body.machine}»`);
    } catch (err) { toast(err.message, 'error'); }
  }

  async function saveCard() {
    const btn = $('po-save');
    btn.disabled = true;
    try {
      const body = await api(`/agents/${encodeURIComponent(state.agent.id)}`, { method: 'PATCH', body: JSON.stringify({ purpose: $('po-purpose').value.trim(), notes: $('po-notes').value }) });
      state.agent = { ...body.agent, runAvailability: state.agent.runAvailability };
      renderCardHead();
      $('po-save-note').textContent = 'Сохранено';
      loadFloors({ quiet: true });
    } catch (err) {
      $('po-card-error').textContent = err.message;
      $('po-card-error').hidden = false;
    } finally { btn.disabled = false; }
  }

  function moveFloor() {
    const a = state.agent;
    const existing = $('po-move-box');
    if (existing) { existing.remove(); return; }
    const sel = h('select', { id: 'po-move-select', 'aria-label': 'Этаж' });
    for (const f of state.floors.filter((x) => x.n !== 0)) sel.append(h('option', { value: f.n, text: `${f.n} — ${f.name}`, selected: f.n === a.floor }));
    const box = h('div', { id: 'po-move-box', class: 'po-row' }, sel, h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Переместить', onclick: async () => {
      try {
        const body = await api(`/agents/${encodeURIComponent(a.id)}`, { method: 'PATCH', body: JSON.stringify({ floor: Number(sel.value) }) });
        state.agent = { ...body.agent, runAvailability: state.agent.runAvailability };
        box.remove();
        renderCard();
        await loadFloors({ quiet: true });
        toast(`Агент перемещён: ${floorLabel(body.agent.floor)}`);
      } catch (err) { toast(err.message, 'error'); }
    } }));
    $('po-run-note').before(box);
    sel.focus();
  }

  /** Скрыть агента с этажа или вернуть; подтверждение глаголом внутри карточки (TX-1: без системного «ОК»). */
  async function hideAgent() {
    const a = state.agent;
    if (a.hidden) {
      try {
        await api(`/agents/${encodeURIComponent(a.id)}/restore`, { method: 'POST' });
        await loadFloors({ quiet: true });
        await openCard(a.id);
        toast('Агент возвращён в офис');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    const existing = $('po-hide-box');
    if (existing) { existing.remove(); return; }
    const box = h('div', { id: 'po-hide-box', class: 'po-row', role: 'group', 'aria-label': 'Подтверждение' },
      h('span', { class: 'hint', text: `Скрыть «${a.name}» из офиса? Запись и журнал сохранятся; вернуть можно из карточки, найдя агента поиском.` }),
      h('button', { class: 'btn btn-danger btn-sm', type: 'button', text: 'Скрыть', onclick: async () => {
        try {
          await api(`/agents/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
          closePanels();
          await loadFloors();
          toast('Агент скрыт: найти и вернуть его можно поиском');
        } catch (err) { toast(err.message, 'error'); }
      } }),
      h('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: 'Отмена', onclick: () => box.remove() }));
    $('po-run-note').before(box);
    box.querySelector('button').focus();
  }

  function setTab(tab) {
    state.tab = tab;
    for (const btn of document.querySelectorAll('.po-tabs [role="tab"]')) btn.setAttribute('aria-selected', btn.dataset.tab === tab ? 'true' : 'false');
    for (const sec of document.querySelectorAll('.po-tab')) sec.hidden = sec.id !== `po-tab-${tab}`;
    if (tab === 'journal') loadJournal();
    if (tab === 'chat') $('po-chat-input').focus();
  }

  /* ---------- журнал ---------- */

  async function loadJournal() {
    const a = state.agent;
    if (!a) return;
    const list = $('po-journal');
    $('po-journal-loading').hidden = false;
    try {
      const q = new URLSearchParams({ agent: a.id, limit: '100' });
      const status = $('po-journal-status').value;
      const from = $('po-journal-from').value;
      const to = $('po-journal-to').value;
      if (status) q.set('status', status);
      if (from) q.set('from', `${from}T00:00:00`);
      if (to) q.set('to', `${to}T23:59:59`);
      const body = await api(`/runs?${q}`);
      list.replaceChildren();
      $('po-journal-empty').hidden = body.runs.length > 0;
      for (const r of body.runs) {
        list.append(h('details', { class: 'po-journal-item' },
          h('summary', null,
            h('div', null, h('b', { text: r.gist || r.request.slice(0, 100) || 'без текста' }),
              h('span', { class: 'po-journal-meta', text: `${fmtDate(r.startedAt)} · ${ORIGIN_RU[r.origin] || r.origin} · ${r.model || 'модель не записана'}${r.durationMs !== null ? ` · ${fmtDuration(r.durationMs)}` : ''}` })),
            h('span', { class: 'po-status', 'data-status': r.status, text: STATUS_RU[r.status] || r.status })),
          h('div', { class: 'po-journal-body' },
            h('h4', { text: 'Поручение' }), h('pre', { text: r.request || '—' }),
            h('h4', { text: r.status === 'failed' ? 'Ошибка' : 'Итог' }), h('pre', { text: (r.status === 'failed' && r.error) ? r.error : (r.result || '—') }),
            r.filesChanged.length ? h('h4', { text: 'Изменённые файлы' }) : null,
            r.filesChanged.length ? h('pre', { text: r.filesChanged.join('\n') }) : null,
            h('h4', { text: 'Расход' }), h('p', { text: `вход ${fmtNum(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens)} · выход ${fmtNum(r.outputTokens)} токенов${r.costUsd ? ` · ${r.costUsd.toLocaleString('ru-RU', { maximumFractionDigits: 3 })} USD` : ''}${r.turns ? ` · ходов ${r.turns}` : ''}` }))));
      }
    } catch (err) {
      $('po-card-error').textContent = `Журнал не загрузился: ${err.message}`;
      $('po-card-error').hidden = false;
    } finally { $('po-journal-loading').hidden = true; }
  }

  /* ---------- чат ---------- */

  function setMode(mode) {
    if (state.streaming) return;
    state.mode = mode;
    for (const btn of document.querySelectorAll('.po-modes [role="radio"]')) btn.setAttribute('aria-checked', btn.dataset.mode === mode ? 'true' : 'false');
    $('po-chat-frame').dataset.mode = mode;
    const run = state.agent && state.agent.runAvailability;
    $('po-mode-note').textContent = mode === 'help'
      ? 'Справка отвечает по карточке и журналу. Сам агент не запускается.'
      : (run && run.ok ? 'Запуск: отвечает настоящий агент со своими навыками и инструментами. Каждый запуск попадает в журнал.' : `Запуск недоступен: ${run ? run.reason : ''}`);
    $('po-chat-send').textContent = mode === 'help' ? 'Спросить' : 'Запустить';
    $('po-chat-send').disabled = mode === 'run' && !(run && run.ok);
    $('po-chat-input').placeholder = mode === 'help' ? 'Например: что ты умеешь?' : 'Например: проверь ветку по политике и перечисли замечания';
    $('po-chat-badge').hidden = !(mode === 'run' && state.streaming);
    renderChatLog();
  }

  function chatLogOf() {
    if (!state.agent) return [];
    const key = `${state.agent.id}:${state.mode}`;
    if (!state.helpHistory.has(key)) state.helpHistory.set(key, []);
    return state.helpHistory.get(key);
  }

  function renderChatLog() {
    const log = $('po-chat-log');
    log.replaceChildren();
    const items = chatLogOf();
    $('po-chat-empty').hidden = items.length > 0;
    for (const m of items) log.append(renderMessage(m));
    log.scrollTop = log.scrollHeight;
  }

  function renderMessage(m) {
    if (m.role === 'tool') {
      return h('li', { class: 'po-msg', 'data-role': 'event' }, h('details', { class: 'po-msg-tool', 'data-error': m.error ? 'true' : 'false' },
        h('summary', { text: m.title }), h('pre', { text: m.text || '' })));
    }
    if (m.role === 'error') return h('li', { class: 'po-msg mod-error', 'data-role': 'event', role: 'alert', text: m.text });
    const item = h('li', { class: 'po-msg', 'data-role': m.role });
    if (m.role === 'assistant') item.append(h('span', { class: 'po-msg-label', text: m.label || (state.mode === 'help' ? 'Ответ нейросети (справка)' : 'Ответ агента') }));
    item.append(h('span', { class: 'po-msg-text', text: m.text }));
    if (m.agents && m.agents.length) {
      const row = h('div', { class: 'po-msg-agents' });
      for (const a of m.agents) row.append(h('button', { class: 'btn btn-quiet btn-sm', type: 'button', text: `Перейти к агенту: ${a.name}`, title: a.why, onclick: () => goToAgent(a.id, m.question) }));
      item.append(row, h('ul', { class: 'po-list' }, ...m.agents.map((a) => h('li', { text: `${a.name} — ${a.why}` }))));
    }
    return item;
  }

  async function sendChat(e) {
    e.preventDefault();
    if (state.streaming || !state.agent) return;
    const input = $('po-chat-input');
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    const items = chatLogOf();
    const history = items.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, content: m.text }));
    items.push({ role: 'user', text });
    const reply = { role: 'assistant', text: '' };
    items.push(reply);
    input.value = '';
    renderChatLog();
    const ctrl = new AbortController();
    state.streaming = ctrl;
    const send = $('po-chat-send');
    send.disabled = true;
    $('po-chat-stop').hidden = state.mode !== 'run';
    $('po-chat-badge').hidden = state.mode !== 'run';
    $('po-chat-status').textContent = state.mode === 'help' ? 'Справка отвечает…' : 'Агент работает…';
    const agent = state.agent;
    try {
      if (state.mode === 'help') {
        await streamPost(`/agents/${encodeURIComponent(agent.id)}/ask`, { message: text, history }, (name, data) => {
          if (name === 'text') { reply.text += data.delta; updateLast(reply); }
          else if (name === 'done') { reply.text = data.text; reply.label = `Ответ нейросети (справка) · ${data.model || data.provider}`; updateLast(reply); }
          else if (name === 'error') { reply.text = reply.text || ''; items.push({ role: 'error', text: data.error }); renderChatLog(); }
        }, ctrl.signal);
      } else {
        const sessionId = state.runSession.get(agent.id) || '';
        // пока ответа нет, вызовы инструментов встают перед ним: итог читается после работы, а не над ней
        const beforeReply = (item) => {
          const idx = items.indexOf(reply);
          if (idx >= 0 && !reply.text) { items.splice(idx, 1); items.push(item, reply); } else items.push(item);
          renderChatLog();
        };
        await streamPost(`/agents/${encodeURIComponent(agent.id)}/run`, { message: text, sessionId }, (name, data) => {
          if (name === 'run') { state.runId = data.runId; }
          else if (name === 'init') { if (data.sessionId) state.runSession.set(agent.id, data.sessionId); reply.label = `Ответ агента · ${data.model || agent.model}`; updateLast(reply); }
          else if (name === 'text') { reply.text += data.delta; updateLast(reply); }
          else if (name === 'tool') beforeReply({ role: 'tool', title: `${data.nested ? '↳ ' : ''}инструмент ${data.name}`, text: data.input });
          else if (name === 'tool_result') beforeReply({ role: 'tool', title: data.error ? 'результат инструмента: ошибка' : 'результат инструмента', text: data.text, error: data.error });
          else if (name === 'permission') beforeReply({ role: 'tool', title: `разрешение: ${data.tool}`, text: data.input });
          else if (name === 'done') {
            if (data.sessionId) state.runSession.set(agent.id, data.sessionId);
            if (!reply.text && data.result) reply.text = data.result;
            reply.label = `Ответ агента · ${data.model || agent.model} · ${STATUS_RU[data.status] || data.status}`;
            updateLast(reply);
            if (data.status === 'failed' && data.error) { items.push({ role: 'error', text: data.error }); renderChatLog(); }
            if (data.status === 'stopped') { items.push({ role: 'error', text: 'Запуск прерван.' }); renderChatLog(); }
          } else if (name === 'error') { items.push({ role: 'error', text: data.error }); renderChatLog(); }
        }, ctrl.signal);
      }
    } catch (err) {
      if (err.name !== 'AbortError') { items.push({ role: 'error', text: err.message }); renderChatLog(); }
    } finally {
      if (!reply.text) { const idx = items.indexOf(reply); if (idx >= 0 && !items.slice(idx + 1).length) items.splice(idx, 1); }
      state.streaming = null;
      state.runId = null;
      send.disabled = false;
      $('po-chat-stop').hidden = true;
      $('po-chat-badge').hidden = true;
      $('po-chat-status').textContent = '';
      renderChatLog();
      if (state.mode === 'run') { loadFloors({ quiet: true }); if (state.tab === 'journal') loadJournal(); }
    }
  }

  function updateLast(reply) {
    const log = $('po-chat-log');
    const last = log.lastElementChild;
    if (last && last.dataset.role === 'assistant') {
      const textEl = last.querySelector('.po-msg-text');
      if (textEl) textEl.textContent = reply.text;
      const label = last.querySelector('.po-msg-label');
      if (label && reply.label) label.textContent = reply.label;
      log.scrollTop = log.scrollHeight;
    } else renderChatLog();
  }

  async function stopRun() {
    if (!state.runId) { if (state.streaming) state.streaming.abort(); return; }
    try { await api(`/runs/${encodeURIComponent(state.runId)}/stop`, { method: 'POST' }); toast('Запуск прерывается'); } catch (err) { toast(err.message, 'error'); }
  }

  function newConversation() {
    if (state.streaming) return;
    if (!state.agent) return;
    state.helpHistory.set(`${state.agent.id}:${state.mode}`, []);
    if (state.mode === 'run') state.runSession.delete(state.agent.id);
    renderChatLog();
    $('po-chat-input').focus();
  }

  /* ---------- директор ---------- */

  function openDirector() {
    $('po-card').hidden = true;
    renderDirectorLog();
    openPanel($('po-director'));
    window.PixelSprites.drawPortrait($('po-director-portrait'), window.PixelSprites.DIRECTOR_LOOK, { state: 'free' });
    $('po-director-input').focus();
  }

  function renderDirectorLog() {
    const log = $('po-director-log');
    log.replaceChildren();
    $('po-director-empty').hidden = state.directorHistory.length > 0;
    for (const m of state.directorHistory) log.append(renderMessage(m));
    log.scrollTop = log.scrollHeight;
  }

  async function askDirector(e) {
    e.preventDefault();
    const input = $('po-director-input');
    const text = input.value.trim();
    if (!text) { input.focus(); return; }
    const send = $('po-director-send');
    if (send.disabled) return;
    const history = state.directorHistory.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, content: m.text }));
    state.directorHistory.push({ role: 'user', text });
    input.value = '';
    renderDirectorLog();
    send.disabled = true;
    $('po-director-status').textContent = 'Директор думает…';
    try {
      await streamPost('/director', { message: text, history }, (name, data) => {
        if (name === 'done') {
          const answer = { role: 'assistant', label: `Директор · ${data.model || data.provider}`, text: data.answer, agents: data.agents, question: text };
          if (data.needNew) answer.text += `\n\nПодходящего агента нет. Можно создать нового: ${data.newAgentBrief || 'опишите задачу подробнее'}`;
          state.directorHistory.push(answer);
        } else if (name === 'error') state.directorHistory.push({ role: 'error', text: data.error });
      });
    } catch (err) {
      state.directorHistory.push({ role: 'error', text: err.message });
    } finally {
      send.disabled = false;
      $('po-director-status').textContent = '';
      renderDirectorLog();
    }
  }

  async function goToAgent(id, question) {
    const a = state.agents.get(id);
    if (a) { goToFloor(a.floor); scene.highlight(id); }
    await openCard(id, 'chat');
    if (question) $('po-chat-input').value = question;
  }

  /* ---------- поиск и клавиши ---------- */

  async function search(e) {
    e.preventDefault();
    const q = $('po-q').value.trim();
    if (q.length < 2) { toast('Введите хотя бы два знака'); return; }
    try {
      const body = await api(`/search?q=${encodeURIComponent(q)}`);
      if (!body.agents.length) { toast('Агент не найден: попробуйте другое слово'); return; }
      const first = body.agents[0];
      if (first.hidden) { await openCard(first.id); toast(`${first.name} скрыт из офиса — вернуть можно кнопкой в карточке`); return; }
      goToFloor(first.floor);
      scene.highlight(first.id);
      toast(body.agents.length > 1 ? `Найдено: ${body.agents.length}, первый — ${first.name}` : `Найден: ${first.name}`);
      renderFloorChips();
    } catch (err) { toast(err.message, 'error'); }
  }

  function onKey(e) {
    // Esc закрывает тост ошибки даже из поля ввода: ошибка чаще всего появляется после отправки из чата
    if (e.key === 'Escape' && !$('toast').hidden) { $('toast').hidden = true; return; }
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.key === 'Escape') {
      if (!$('po-card').hidden || !$('po-director').hidden) closePanels();
      else if (scene.view === 'floor') showFacade();
      return;
    }
    if (/^[1-5]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) goToFloor(Number(e.key));
    if (e.key === '0') goToFloor(0);
  }

  /* ---------- запуск ---------- */

  function wire() {
    for (const btn of document.querySelectorAll('.po-lift-btn[data-floor]')) btn.addEventListener('click', () => goToFloor(Number(btn.dataset.floor)));
    $('po-facade').addEventListener('click', showFacade);
    $('po-search').addEventListener('submit', search);
    $('po-director-btn').addEventListener('click', openDirector);
    $('po-empty-director').addEventListener('click', openDirector);
    $('toast').addEventListener('click', () => { $('toast').hidden = true; });
    $('toast').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') { e.preventDefault(); $('toast').hidden = true; } });
    $('po-card-close').addEventListener('click', closePanels);
    $('po-director-close').addEventListener('click', closePanels);
    $('po-scrim').addEventListener('click', closePanels);
    for (const btn of document.querySelectorAll('.po-tabs [role="tab"]')) btn.addEventListener('click', () => setTab(btn.dataset.tab));
    for (const btn of document.querySelectorAll('.po-modes [role="radio"]')) btn.addEventListener('click', () => setMode(btn.dataset.mode));
    $('po-act-ask').addEventListener('click', () => { setTab('chat'); setMode('help'); });
    $('po-act-run').addEventListener('click', () => { setTab('chat'); setMode('run'); });
    $('po-act-move').addEventListener('click', moveFloor);
    $('po-act-hide').addEventListener('click', hideAgent);
    $('po-model').addEventListener('change', (e) => changeModel(e.target.value));
    $('po-model-reset').addEventListener('click', () => changeModel(''));
    $('po-model-write').addEventListener('click', writeModel);
    $('po-save').addEventListener('click', saveCard);
    $('po-journal-apply').addEventListener('click', loadJournal);
    $('po-chat-form').addEventListener('submit', sendChat);
    $('po-chat-stop').addEventListener('click', stopRun);
    $('po-chat-new').addEventListener('click', newConversation);
    $('po-director-form').addEventListener('submit', askDirector);
    $('po-chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('po-chat-form').requestSubmit(); });
    $('po-director-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('po-director-form').requestSubmit(); });
    document.addEventListener('keydown', onKey);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) loadFloors({ quiet: true }); });
  }

  /** Режим нейросети на странице (AG-9): облако, локальная или демо — из /api/health платформы. */
  async function loadAiBadge() {
    const el = $('po-ai-badge');
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const body = await res.json();
      const mode = body.aiMode === 'live' ? 'облако' : body.aiMode === 'local' ? 'локальная' : 'демо';
      el.textContent = `Нейросеть: ${mode}${body.model ? ` · ${body.model}` : ''}`;
    } catch {
      el.textContent = 'Нейросеть: режим неизвестен';
    }
  }

  async function init() {
    scene = window.PixelScene.create($('po-canvas'), { onHover, onClick, reducedMotion: reduced });
    wire();
    loadAiBadge();
    await loadFloors();
    setLiftButtons();
    state.pollTimer = setInterval(() => { if (!document.hidden) loadFloors({ quiet: true }); }, POLL_MS);
    window.__pixelOffice = { state, scene, goToFloor, showFacade, openCard, openDirector, loadFloors };
  }

  document.addEventListener('DOMContentLoaded', init);
})();
