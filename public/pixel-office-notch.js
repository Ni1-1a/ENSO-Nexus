'use strict';
/**
 * «Чёлка» офиса (14.12.2026, по образцу Lumio): тёмная плашка у верхнего края
 * страницы. В покое — кто сейчас работает и часы; когда агент закончил или
 * его запуск упал — плашка раскрывается «звонком» с кнопками; по нажатию на
 * плашку — короткий список работающих и ждущих и переход в офис.
 *
 * Включается ТОЛЬКО галочкой «Показывать в чёлке» на странице офиса: флаг
 * `enso-office-notch` и путь офиса `enso-office-base` лежат в localStorage
 * этого браузера, поэтому скрытый адрес офиса нигде в разметке не назван.
 * На прочих страницах скрипт подгружает общий каркас (shell.js) — и тоже
 * только при выставленном флаге. Файл самодостаточен: стили и спрайты
 * подтягивает сам.
 */
(function () {
  if (window.OfficeNotch) return;
  const FLAG = 'enso-office-notch';
  const BASE_KEY = 'enso-office-base';
  const ACCESS_KEY = 'enso-office-access';
  const POLL_MS = 10000;
  const CALL_MS = 14000;
  const read = (key) => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
  const onOfficePage = () => document.body && document.body.dataset.page === 'pixel-office';

  function base() {
    if (onOfficePage()) return /\.html$/.test(location.pathname) ? '/office' : (location.pathname.replace(/\/+$/, '') || '/office');
    const saved = read(BASE_KEY);
    return /^\/[\w\-/]{1,120}$/.test(saved) ? saved : '/office';
  }

  const st = { on: false, root: null, timer: null, clock: null, prev: null, agents: [], limits: null, queue: [], call: null, callTimer: null, open: false, failed: 0 };

  function h(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return node;
  }

  function ensureAssets() {
    if (!document.querySelector('link[data-office-notch]')) {
      const link = h('link', { rel: 'stylesheet', href: '/pixel-office-notch.css?v=1', 'data-office-notch': '1' });
      document.head.append(link);
    }
    // звук «звонка» на остальных страницах платформы; на странице офиса файл уже подключён
    if (!window.OfficeSound && !document.querySelector('script[data-office-sound]')) document.head.append(h('script', { src: '/pixel-office-sound.js?v=1', 'data-office-sound': '1' }));
    if (window.PixelSprites) return Promise.resolve();
    return new Promise((resolve) => {
      const s = h('script', { src: '/pixel-office-sprites.js?v=2' });
      s.onload = resolve;
      s.onerror = resolve; // без спрайтов плашка покажет только счётчики
      document.head.append(s);
    });
  }

  function avatar(id, state, size) {
    const c = h('canvas', { width: '64', height: '64', 'aria-hidden': 'true', class: 'on-avatar' });
    c.style.width = `${size}px`; c.style.height = `${size}px`;
    if (window.PixelSprites) window.PixelSprites.drawPortrait(c, window.PixelSprites.character(id), { state });
    return c;
  }

  const doing = (a) => {
    const gist = a.lastRun && a.lastRun.gist ? a.lastRun.gist : '';
    if (a.state === 'working') return gist || 'выполняет поручение';
    if (a.state === 'error') return gist ? `не справился: ${gist}` : 'последний запуск завершился ошибкой';
    return gist || a.purpose || '';
  };

  /* ---------- разметка ---------- */

  function build() {
    const pill = h('button', { class: 'on-pill', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'office-notch-drop', onclick: toggleDrop },
      h('span', { class: 'on-faces' }), h('span', { class: 'on-count' }),
      h('span', { class: 'on-right' }, h('span', { class: 'on-clock' }), h('span', { class: 'on-meter', 'aria-hidden': 'true' }, h('span', { class: 'on-meter-fill' }))));
    const call = h('div', { class: 'on-call', role: 'status', 'aria-live': 'polite', hidden: true });
    const drop = h('div', { class: 'on-drop', id: 'office-notch-drop', hidden: true });
    const root = h('div', { id: 'office-notch', 'data-state': 'idle' }, pill, call, drop);
    document.body.append(root);
    st.root = root;
    document.addEventListener('keydown', onKey);
    document.addEventListener('click', onOutside);
    tick();
    st.clock = setInterval(tick, 15000);
  }

  function tick() {
    if (!st.root) return;
    const d = new Date();
    st.root.querySelector('.on-clock').textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function renderPill() {
    if (!st.root) return;
    const working = st.agents.filter((a) => a.state === 'working');
    const waiting = st.agents.filter((a) => a.state === 'error');
    const faces = st.root.querySelector('.on-faces');
    faces.replaceChildren();
    const lead = [...waiting, ...working].slice(0, 3);
    for (const a of lead) faces.append(avatar(a.id, a.state, 22));
    if (!lead.length) faces.append(h('span', { class: 'on-dot', 'aria-hidden': 'true' }));
    st.root.querySelector('.on-count').textContent = waiting.length ? `ждут: ${waiting.length}` : working.length ? `работают: ${working.length}` : 'тихо';
    st.root.dataset.state = st.call ? 'call' : waiting.length ? 'waiting' : working.length ? 'working' : 'idle';
    const l = st.limits || {};
    const share = l.runsPerHour > 0 ? Math.min(100, Math.round((l.hourRuns / l.runsPerHour) * 100)) : 0;
    st.root.querySelector('.on-meter-fill').style.width = `${share}%`;
    st.root.querySelector('.on-pill').setAttribute('aria-label', `Офис агентов: работают ${working.length}, ждут вас ${waiting.length}. Открыть список`);
    if (st.open) renderDrop();
  }

  function goTo(agentId, tab) {
    closeDrop();
    if (onOfficePage()) { window.dispatchEvent(new CustomEvent('office-notch-open', { detail: { agentId: agentId || '', tab: tab || 'overview' } })); return; }
    location.href = agentId ? `${base()}?agent=${encodeURIComponent(agentId)}` : base();
  }

  function renderDrop() {
    const drop = st.root.querySelector('.on-drop');
    const rows = st.agents.filter((a) => a.state === 'error' || a.state === 'working').sort((p, q) => (p.state === 'error' ? 0 : 1) - (q.state === 'error' ? 0 : 1));
    const list = h('ul', { class: 'on-list' });
    for (const a of rows.slice(0, 8)) {
      list.append(h('li', null, h('button', { class: 'on-row', type: 'button', 'data-state': a.state, onclick: () => goTo(a.id, a.state === 'error' ? 'journal' : 'overview') },
        avatar(a.id, a.state, 28), h('span', { class: 'on-row-text' }, h('b', { text: a.name }), h('span', { text: `${a.state === 'error' ? 'ждёт вас' : 'работает'} · ${doing(a)}` })))));
    }
    const parts = [
      h('p', { class: 'on-drop-title', text: rows.length ? 'Сейчас в офисе' : 'Никто не работает и никто не ждёт' }),
      rows.length ? list : null,
      rows.length > 8 ? h('p', { class: 'on-drop-more', text: `и ещё ${rows.length - 8}` }) : null,
      h('div', { class: 'on-actions' }, h('button', { class: 'on-btn on-btn-main', type: 'button', text: onOfficePage() ? 'К залу' : 'Открыть офис', onclick: () => goTo('') })),
    ];
    drop.replaceChildren(...parts.filter(Boolean));
  }

  function toggleDrop() { if (st.open) closeDrop(); else openDrop(); }
  function openDrop() {
    st.open = true;
    renderDrop();
    st.root.querySelector('.on-drop').hidden = false;
    st.root.querySelector('.on-pill').setAttribute('aria-expanded', 'true');
  }
  function closeDrop() {
    if (!st.root) return;
    st.open = false;
    st.root.querySelector('.on-drop').hidden = true;
    st.root.querySelector('.on-pill').setAttribute('aria-expanded', 'false');
  }
  function onKey(e) { if (e.key === 'Escape' && st.root && (st.open || st.call)) { closeDrop(); endCall(); } }
  function onOutside(e) { if (st.open && st.root && !st.root.contains(e.target)) closeDrop(); }

  /* ---------- «звонок»: агент закончил или ждёт ---------- */

  function nextCall() {
    if (st.call || !st.queue.length || !st.root) return;
    const c = st.queue.shift();
    st.call = c;
    const box = st.root.querySelector('.on-call');
    box.dataset.kind = c.kind;
    box.replaceChildren(
      avatar(c.agent.id, c.agent.state, 44),
      h('div', { class: 'on-call-body' },
        h('p', { class: 'on-call-who' }, h('b', { text: c.agent.name }), h('span', { text: c.kind === 'error' ? ' ждёт вас' : ' готов' })),
        h('p', { class: 'on-call-what', text: c.kind === 'error' ? (doing(c.agent) || 'Запуск завершился ошибкой') : (c.agent.lastRun && c.agent.lastRun.gist ? c.agent.lastRun.gist : 'Поручение выполнено') }),
        h('div', { class: 'on-actions' },
          h('button', { class: 'on-btn on-btn-main', type: 'button', text: 'Открыть', onclick: () => { const id = c.agent.id; endCall(); goTo(id, 'journal'); } }),
          h('button', { class: 'on-btn', type: 'button', text: 'Понятно', onclick: endCall }))));
    box.hidden = false;
    // на странице офиса сигнал даёт сама страница — два раза не звучит
    if (window.OfficeSound && !onOfficePage()) window.OfficeSound.play(c.kind === 'error' ? 'error' : 'done');
    closeDrop();
    renderPill();
    clearTimeout(st.callTimer);
    // «готов» уходит сам; «ждёт вас» остаётся до нажатия
    if (c.kind !== 'error') st.callTimer = setTimeout(endCall, CALL_MS);
  }

  function endCall() {
    if (!st.root || !st.call) return;
    clearTimeout(st.callTimer);
    st.call = null;
    st.root.querySelector('.on-call').hidden = true;
    renderPill();
    setTimeout(nextCall, 400);
  }

  /** Сравнить два снимка: кто закончил и у кого запуск упал. */
  function diff(agents) {
    const now = new Map(agents.map((a) => [a.id, { state: a.state, run: a.lastRun ? a.lastRun.id : '' }]));
    if (st.prev) {
      for (const a of agents) {
        const was = st.prev.get(a.id);
        if (!was) continue;
        const run = a.lastRun ? a.lastRun.id : '';
        if (a.state === 'error' && (was.state !== 'error' || was.run !== run)) st.queue.push({ kind: 'error', agent: a });
        else if (was.state === 'working' && a.state !== 'working' && a.lastRun && a.lastRun.status === 'done') st.queue.push({ kind: 'done', agent: a });
      }
    }
    st.prev = now;
  }

  async function poll() {
    if (!st.on || document.hidden) return;
    try {
      const key = read(ACCESS_KEY);
      const res = await fetch(`${base()}/api/floors`, { cache: 'no-store', headers: key ? { 'X-Office-Access': key } : {} });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      st.failed = 0;
      st.limits = body.limits || null;
      st.agents = [];
      for (const f of body.floors || []) for (const a of f.agents || []) if (a.source !== 'director') st.agents.push(a);
      if (!st.on || !st.root) return;
      diff(st.agents);
      st.root.hidden = false;
      renderPill();
      nextCall();
    } catch {
      // офис закрыт ключом или недоступен: плашка прячется и не шумит
      st.failed++;
      if (st.failed >= 2 && st.root) st.root.hidden = true;
    }
  }

  /* ---------- включение ---------- */

  async function enable() {
    if (st.on) return;
    st.on = true;
    await ensureAssets();
    if (!st.on) return;
    if (!st.root) build();
    st.root.hidden = false;
    document.documentElement.dataset.officeNotch = 'on';
    await poll();
    st.timer = setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', poll);
  }

  function disable() {
    st.on = false;
    clearInterval(st.timer);
    clearInterval(st.clock);
    clearTimeout(st.callTimer);
    document.removeEventListener('visibilitychange', poll);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('click', onOutside);
    if (st.root) st.root.remove();
    st.root = null; st.prev = null; st.queue = []; st.call = null; st.open = false;
    delete document.documentElement.dataset.officeNotch;
  }

  window.OfficeNotch = { enable, disable, refresh: poll, get state() { return st; } };

  const start = () => { if (read(FLAG) === '1') enable(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
