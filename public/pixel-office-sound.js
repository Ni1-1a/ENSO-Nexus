/**
 * Звуки офиса: короткие сигналы, когда агент закончил, когда он ждёт вас и
 * когда в общий офис вошёл коллега. Файлов нет — тон собирается в браузере
 * (Web Audio). Выключено, пока человек сам не поставит галочку «Звук»:
 * настройка хранится в этом браузере (enso-office-sound).
 *
 * Браузер разрешает звук только после действия человека на странице, поэтому
 * контекст открывается по первому нажатию; до него сигналы молча пропускаются.
 */
(function () {
  'use strict';
  if (window.OfficeSound) return;

  const KEY = 'enso-office-sound';
  const VOLUME = 0.05;
  // нота: [частота, начало, длительность] в секундах
  const TUNES = {
    done: [[659, 0, 0.11], [880, 0.12, 0.2]],
    error: [[440, 0, 0.14], [330, 0.17, 0.26]],
    join: [[523, 0, 0.07], [659, 0.08, 0.09]],
  };
  let ctx = null;
  let lastAt = 0;

  const enabled = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };

  function unlock() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try {
      if (!ctx) ctx = new Ctor();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    } catch { ctx = null; }
    return ctx;
  }

  /** Сыграть сигнал. force — проба при включении галочки. Возвращает, прозвучал ли он. */
  function play(kind, { force = false } = {}) {
    const tune = TUNES[kind];
    if (!tune || (!force && !enabled())) return false;
    const audio = unlock();
    if (!audio || audio.state !== 'running') return false;
    // несколько событий одного опроса не сливаются в треск
    const now = Date.now();
    if (!force && now - lastAt < 700) return false;
    lastAt = now;
    const t0 = audio.currentTime + 0.02;
    for (const [freq, at, len] of tune) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + at);
      gain.gain.linearRampToValueAtTime(VOLUME, t0 + at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
      osc.connect(gain).connect(audio.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + len + 0.02);
    }
    return true;
  }

  function set(on) {
    try { if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch { /* приватный режим */ }
    if (on) unlock();
  }

  // первое нажатие на странице открывает звук, если он включён
  const arm = () => { if (enabled()) unlock(); };
  document.addEventListener('pointerdown', arm, { passive: true });
  document.addEventListener('keydown', arm);

  window.OfficeSound = { play, set, enabled };
})();
