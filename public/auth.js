'use strict';
/**
 * Вход на платформу по «Фамилия Имя» и ПИН-коду.
 *
 * ПИН-код (4–8 цифр) человек придумывает при первом входе и дальше вводит
 * его же; сбрасывает его владелец платформы. Список людей не показывается и
 * не подсказывается, частота попыток ограничена на сервере. Поле ПИН-кода
 * дорисовывается здесь, а не в разметке: форма входа повторена на девяти
 * страницах, и сервер может работать без ПИН-кода (LOGIN_PIN=0).
 *
 * Состояние экрана — одно: атрибут `data-state` на контейнере.
 *   enter   — Фамилия, Имя и ПИН-код, кнопка «Войти на платформу»
 *   pending — заявка отправлена, ждём одобрения владельца
 *   fail    — сервер недоступен
 */
(function () {
  const AUTH_KEY = 'enso-pilot1-auth';
  const DEVICE_KEY = 'enso-pilot1-device';
  const el = (id) => document.getElementById(id);

  /**
   * ID устройства нужен серверу уже при входе, а заводил его позже app.js
   * (ensureDevice при восстановлении сессии). Из-за этого при ПЕРВОМ входе
   * deviceId уходил пустым, и устройство человеку не записывалось никогда.
   * Ключ тот же, что в app.js: созданное здесь оно и подхватит.
   */
  function ensureDeviceId() {
    let d = localStorage.getItem(DEVICE_KEY);
    if (!d) {
      d = (crypto.randomUUID ? crypto.randomUUID() : `d-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      localStorage.setItem(DEVICE_KEY, d);
    }
    return d;
  }

  const state = { user: null, token: '', mode: 'free', requireLogin: true, pin: false };

  /** Поле ПИН-кода — после «Имя»; создаётся один раз, когда сервер его требует. */
  function ensurePinField() {
    if (el('auth-pin')) return;
    const label = document.createElement('label');
    label.className = 'auth-field';
    const caption = document.createElement('span');
    caption.textContent = 'ПИН-код';
    const input = document.createElement('input');
    input.id = 'auth-pin';
    input.type = 'password';
    input.name = 'pin';
    input.inputMode = 'numeric';
    input.maxLength = 8;
    input.autocomplete = 'off';
    input.required = true;
    input.setAttribute('aria-describedby', 'auth-pin-note');
    const note = document.createElement('small');
    note.id = 'auth-pin-note';
    note.className = 'auth-field-note';
    note.textContent = 'От 4 до 8 цифр. При первом входе придумайте его.';
    label.append(caption, input, note);
    el('auth-first').closest('label').after(label);
    input.addEventListener('input', () => showError(''));
  }

  /**
   * Кнопка «Войти без авторизации» — только когда сервер её разрешил
   * (TEST_LOGIN=1, время испытаний). Дорисовывается здесь по той же причине,
   * что и поле ПИН-кода: форма входа повторена на девяти страницах.
   */
  function ensureTestButton() {
    if (el('auth-test')) return;
    const btn = document.createElement('button');
    btn.id = 'auth-test';
    btn.type = 'button';
    btn.className = 'btn btn-quiet auth-test';
    btn.textContent = 'Войти без авторизации (тест)';
    el('auth-submit').after(btn);
    btn.addEventListener('click', enterTest);
  }

  async function enterTest() {
    showError('');
    setBusy(true);
    try {
      const { status, data } = await post('/auth/test', { deviceId: ensureDeviceId() });
      if (data.status === 'active') {
        remember(data.token, data.user);
        await leaveToApp();
        if (window.onAuthEntered) window.onAuthEntered(data.user);
        return;
      }
      showError(data.error || (status === 429
        ? 'Слишком много попыток подряд. Подождите минуту.'
        : 'Тестовый вход не удался. Попробуйте ещё раз.'));
    } catch {
      setState('fail');
    } finally {
      setBusy(false);
    }
  }

  function stored() {
    try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch { return null; }
  }
  function remember(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem(AUTH_KEY, JSON.stringify({ token, user }));
  }
  function forget() {
    state.token = '';
    state.user = null;
    localStorage.removeItem(AUTH_KEY);
  }

  function setState(name) { el('auth-screen').dataset.state = name; }
  function setBusy(on) { el('auth-screen').dataset.busy = on ? '1' : ''; }

  function showError(text) {
    const box = el('auth-error');
    box.textContent = text || '';
    box.hidden = !text;
  }

  /* ---------------- показ и уход экрана ---------------- */

  function show() {
    document.documentElement.dataset.boot = 'auth';
    const screen = el('auth-screen');
    screen.hidden = false;
    setState('enter');
    setTimeout(() => el('auth-last').focus(), 60);
  }

  /**
   * Уход экрана — «снятый лист»: карточка приподнимается и уходит вверх,
   * подложка растворяется, приложение проявляется под ней. Двигаются только
   * transform и opacity: любое другое свойство дёргает вёрстку на слабых машинах.
   *
   * При «уменьшить движение» переход мгновенный — глобальное правило гасит
   * длительности, поэтому здесь просто не ждём.
   */
  function leaveToApp() {
    const screen = el('auth-screen');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.documentElement.dataset.boot = 'app';
    if (reduced) {
      screen.hidden = true;
      return Promise.resolve();
    }
    screen.classList.add('auth-leaving');
    document.body.classList.add('app-arriving');
    return new Promise((resolve) => {
      setTimeout(() => {
        screen.hidden = true;
        screen.classList.remove('auth-leaving');
        setTimeout(() => document.body.classList.remove('app-arriving'), 520);
        resolve();
      }, 520);
    });
  }

  /* ---------------- обращения к серверу ---------------- */

  async function post(path, body) {
    const res = await fetch(`/api${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  async function loadMode() {
    try {
      const res = await fetch('/api/auth/state');
      // Сервер может быть старее статики: браузер уже получил новый app.js,
      // а перезапуск ещё не случился. Тогда входа на сервере нет вовсе —
      // и запирать человека перед несуществующей дверью нельзя.
      if (!res.ok) return { requireLogin: false, legacy: true };
      const data = await res.json();
      state.mode = data.registration || 'free';
      state.pin = data.pin === true;
      if (state.pin) ensurePinField();
      if (data.testLogin === true) ensureTestButton();
      el('auth-mode-note').textContent = state.mode === 'approval'
        ? 'Регистрация по одобрению: новое имя попадёт в заявки, доступ откроет владелец платформы.'
        : (data.pin === true
          ? 'Регистрация свободная: впервые введённые фамилия, имя и ПИН-код сразу становятся вашим входом.'
          : 'Регистрация свободная: впервые введённые фамилия и имя сразу становятся вашим входом.');
      return data;
    } catch {
      return null;
    }
  }

  async function submit(e) {
    if (e) e.preventDefault();
    const lastName = el('auth-last').value.trim();
    const firstName = el('auth-first').value.trim();
    if (!lastName || !firstName) {
      showError('Заполните фамилию и имя.');
      (lastName ? el('auth-first') : el('auth-last')).focus();
      return;
    }
    const pin = state.pin && el('auth-pin') ? el('auth-pin').value.trim() : '';
    if (state.pin && !/^\d{4,8}$/.test(pin)) {
      showError('Введите ПИН-код: от 4 до 8 цифр. При первом входе придумайте его.');
      el('auth-pin').focus();
      return;
    }
    showError('');
    setBusy(true);
    try {
      const deviceId = ensureDeviceId();
      const { status, data } = await post('/auth/enter', state.pin ? { lastName, firstName, pin, deviceId } : { lastName, firstName, deviceId });
      if (data.status === 'pin-wrong' || data.status === 'locked') {
        showError(data.error);
        el('auth-pin').value = '';
        el('auth-pin').focus();
        return;
      }
      if (data.status === 'active') {
        remember(data.token, data.user);
        await leaveToApp();
        if (window.onAuthEntered) window.onAuthEntered(data.user);
        return;
      }
      if (data.status === 'pending') {
        el('auth-pending-name').textContent = `${lastName} ${firstName}`;
        setState('pending');
        return;
      }
      showError(data.error || (status === 429
        ? 'Слишком много попыток подряд. Подождите минуту.'
        : 'Не удалось войти. Попробуйте ещё раз.'));
    } catch {
      setState('fail');
    } finally {
      setBusy(false);
    }
  }

  /** Повторная проверка из состояния «заявка на рассмотрении». */
  async function recheck() {
    setBusy(true);
    try {
      await submit(null);
    } finally { setBusy(false); }
  }

  /* ---------------- запуск ---------------- */

  /**
   * Возвращает токен, когда человек внутри. Приложение стартует только после
   * этого — иначе первые же запросы уйдут без входа и вернут 401.
   */
  async function start() {
    const saved = stored();
    // вход мог быть выключен на сервере (REQUIRE_LOGIN=0) — тогда экран не нужен
    const mode = await loadMode();
    state.requireLogin = !(mode && mode.requireLogin === false);
    if (mode && mode.requireLogin === false) {
      document.documentElement.dataset.boot = 'app';
      el('auth-screen').hidden = true;
      return '';
    }

    let expired = false;
    if (saved && saved.token) {
      try {
        const res = await fetch('/api/auth/me', { headers: { 'X-User-Token': saved.token } });
        if (res.ok) {
          const data = await res.json();
          if (data.status === 'active') {
            state.token = saved.token;
            state.user = data.user;
            document.documentElement.dataset.boot = 'app';
            el('auth-screen').hidden = true;
            return state.token;
          }
        }
        // сервер ответил и не признал токен — забываем его
        forget();
        expired = true;
      } catch {
        // сервер не ответил: токен НЕ трогаем — после восстановления связи человек
        // останется внутри (раньше forget() стоял после try/catch и стирал токен и тут)
      }
    }

    show();
    // молчаливый возврат на экран входа выглядел как сбой: говорим, что произошло
    if (expired) showError('Сеанс закончился или вход выполнен на другом устройстве. Войдите снова.');
    return new Promise((resolve) => {
      window.onAuthEntered = () => resolve(state.token);
    });
  }

  function init() {
    el('auth-form').addEventListener('submit', submit);
    el('auth-recheck').addEventListener('click', recheck);
    el('auth-another').addEventListener('click', () => { setState('enter'); el('auth-last').focus(); });
    el('auth-retry').addEventListener('click', () => { setState('enter'); loadMode(); });
    for (const id of ['auth-last', 'auth-first']) {
      el(id).addEventListener('input', () => showError(''));
    }
  }

  window.Auth = {
    init, start,
    get token() { return state.token; },
    get user() { return state.user; },
    /** Требуется ли вход на этом сервере: при REQUIRE_LOGIN=0 выходить неоткуда. */
    get requireLogin() { return state.requireLogin; },
    /**
     * Выход. Сервер уведомляется ДО перезагрузки: раньше запрос уходил в
     * `location.reload()` следующей строкой и браузер обрывал его на полпути —
     * токен оставался живым на сервере, хотя в браузере его уже не было.
     * Ответа не ждём дольше двух секунд: недоступный сервер не должен
     * запирать человека внутри записи.
     */
    async signOut() {
      const token = state.token;
      forget();
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'X-User-Token': token },
          signal: AbortSignal.timeout(2000),
        });
      } catch { /* сервер недоступен — локально мы уже вышли */ }
      location.reload();
    },
  };
}());
