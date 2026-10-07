'use strict';
/**
 * Модуль «__NAME__» — отдельная страница /__SLUG__.html, один экран:
 * форма новой записи, открытая запись (загрузка → успех | ошибка) и список
 * записей проекта. Открытая запись — в hash: #/i/:id.
 *
 * Контекст проекта (?project=) читает общий каркас (shell.js). Запись
 * готовится на сервере в фоне — страница опрашивает её, пока статус
 * не станет done или failed. Заготовка создана генератором
 * scripts/new-feature.js по эталону модуля «Вопрос по нормам».
 */
(function () {
  const $ = (id) => document.getElementById(id);
  const P = '__SLUG__';
  const projectId = () => (window.EnsoShell && window.EnsoShell.projectId) || '';

  // статусы — ряд словаря (GLOSSARY, раздел 3)
  const STATUS_LABEL = { queued: 'в очереди', running: 'выполняется', done: 'готово', failed: 'ошибка' };
  const POLL_MS = 2500;

  const state = { items: [], current: null, sending: false };
  let pollTimer = null;

  /* ---------------- помощники ---------------- */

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
  function toast(text, type = 'info') {
    const el = $('toast');
    el.textContent = text;
    el.dataset.type = type;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, type === 'error' ? 6000 : 3000);
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${dd}.${mm}.${d.getFullYear()}, ${hh}:${mi}`;
  }

  const headers = () => {
    const hh = { 'Content-Type': 'application/json' };
    if (window.Auth && window.Auth.token) hh['X-User-Token'] = window.Auth.token;
    return hh;
  };

  async function api(path, opts = {}) {
    const res = await fetch(`/api/${P}${path}`, { ...opts, headers: headers(), cache: 'no-store' });
    let body = null;
    try { body = await res.json(); } catch { body = {}; }
    if (!res.ok) {
      const err = new Error(body.error || `Сервер ответил ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /* ---------------- список ---------------- */

  function renderList() {
    const box = $(`${P}-list`);
    box.replaceChildren();
    $(`${P}-list-empty`).hidden = state.items.length > 0;
    for (const it of state.items) {
      box.append(h('button', { class: 'card mod-card-btn', type: 'button', onclick: () => openItem(it.id) },
        h('p', { class: `${P}-card-title`, text: it.title }),
        h('p', { class: `${P}-card-meta` },
          h('span', { class: `${P}-status`, 'data-status': it.status, text: STATUS_LABEL[it.status] || it.status }),
          ` · ${fmtDate(it.createdAt)}${it.createdByName ? ` · ${it.createdByName}` : ''}`)));
    }
  }

  async function loadList() {
    const errEl = $(`${P}-list-error`);
    errEl.hidden = true;
    try {
      const q = projectId() ? `?project=${encodeURIComponent(projectId())}` : '';
      const body = await api(`/items${q}`);
      state.items = body.items || [];
      renderList();
    } catch (err) {
      errEl.textContent = `Список не загрузился: ${err.message}. Обновите страницу или повторите позже.`;
      errEl.hidden = false;
    }
  }

  /* ---------------- запись ---------------- */

  function renderItem(it) {
    state.current = it;
    $(`${P}-item`).hidden = false;
    $(`${P}-item-title`).textContent = it.title;
    $(`${P}-item-status`).textContent = STATUS_LABEL[it.status] || it.status;
    $(`${P}-item-meta`).textContent = `${fmtDate(it.createdAt)}${it.createdByName ? ` · ${it.createdByName}` : ''}`;
    const progress = $(`${P}-item-progress`);
    const error = $(`${P}-item-error`);
    const body = $(`${P}-item-body`);
    progress.hidden = error.hidden = body.hidden = true;
    $(`${P}-delete`).hidden = !it.canDelete;
    if (it.status === 'queued' || it.status === 'running') {
      progress.textContent = it.progress || 'Выполняется…';
      progress.hidden = false;
      schedulePoll(it.id);
    } else if (it.status === 'failed') {
      error.textContent = it.error || 'Не удалось выполнить. Повторите позже.';
      error.hidden = false;
    } else {
      body.replaceChildren(h('p', { text: (it.result && it.result.text) || 'Готово.' }));
      body.hidden = false;
    }
  }

  function schedulePoll(id) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      try {
        const body = await api(`/items/${encodeURIComponent(id)}`);
        if (state.current && state.current.id === id) renderItem(body.item);
        if (['done', 'failed'].includes(body.item.status)) loadList();
      } catch (err) {
        toast(err.message, 'error');
      }
    }, POLL_MS);
  }

  async function openItem(id) {
    try {
      const body = await api(`/items/${encodeURIComponent(id)}`);
      location.hash = `#/i/${id}`;
      renderItem(body.item);
      $(`${P}-item`).scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function closeItem() {
    clearTimeout(pollTimer);
    state.current = null;
    $(`${P}-item`).hidden = true;
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }

  async function createItem() {
    if (state.sending) return;
    const errEl = $(`${P}-form-error`);
    errEl.hidden = true;
    const title = $(`${P}-title`).value.trim();
    if (!title) {
      errEl.textContent = 'Укажите название записи.';
      errEl.hidden = false;
      $(`${P}-title`).focus();
      return;
    }
    state.sending = true;
    const btn = $(`${P}-create`);
    btn.disabled = true;               // подпись кнопки сохраняется (UI-13)
    try {
      const body = await api('/items', { method: 'POST', body: JSON.stringify({ projectId: projectId(), title }) });
      $(`${P}-title`).value = '';
      await loadList();
      await openItem(body.item.id);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      state.sending = false;
      btn.disabled = false;
    }
  }

  async function deleteItem() {
    const it = state.current;
    if (!it) return;
    const ok = window.EnsoShell
      ? await window.EnsoShell.confirm({ title: 'Удалить запись?', message: it.title, confirmText: 'Удалить', danger: true })
      : window.confirm(`Удалить запись «${it.title}»?`);
    if (!ok) return;
    try {
      await api(`/items/${encodeURIComponent(it.id)}`, { method: 'DELETE' });
      closeItem();
      await loadList();
      toast('Запись удалена');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  /* ---------------- запуск ---------------- */

  function wire() {
    $(`${P}-create`).addEventListener('click', createItem);
    $(`${P}-title`).addEventListener('keydown', (e) => { if (e.key === 'Enter') createItem(); });
    $(`${P}-back`).addEventListener('click', closeItem);
    $(`${P}-delete`).addEventListener('click', deleteItem);
    window.addEventListener('hashchange', route);
  }

  function route() {
    const m = /^#\/i\/([\w-]+)$/.exec(location.hash || '');
    if (m) openItem(m[1]);
    else if (state.current) closeItem();
  }

  async function init() {
    window.Auth.init();                 // вход по «Фамилия Имя» — общий auth.js
    await window.Auth.start();
    if (window.EnsoShell) { window.EnsoShell.renderUser(); await window.EnsoShell.start(); }
    wire();
    await loadList();
    route();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
