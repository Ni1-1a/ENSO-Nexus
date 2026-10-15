/**
 * «Объём здания» — страница объёмной модели варианта посадки.
 *
 * Порядок: вариант сессии → бриф и картинки → подсказки нейросети (каждая
 * применяется только рукой человека) → параметры → сборка на сервере
 * (геометрия кодом, Blender без окна) → просмотр: 3D (glTF в three.js),
 * рендеры, схема, ТЭП, сверка с предельной высотой, файлы.
 */
import * as THREE from './vendor/three.module.min.js';
import { OrbitControls } from './vendor/OrbitControls.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const q = new URLSearchParams(location.search);
const LS_KEY = 'enso-pilot1-session';
const TOK_KEY = 'enso-pilot1-session-tokens';

const state = {
  sessionId: q.get('session') || '', token: '', variantId: q.get('variant') || '',
  variant: null, plan: null, models: [], current: null, images: [], hints: null,
  poll: null, three: null, view: '',
};

/* ---------------- служебное ---------------- */

let toastTimer = null;
function toast(text, type = 'info') {
  const el = $('toast');
  el.textContent = text; el.dataset.type = type; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, type === 'error' ? 6000 : 3000);
}
function showError(text) { const el = $('vl-error'); el.textContent = text || ''; el.hidden = !text; }

function headers(extra = {}) {
  const h = { ...extra };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  if (window.Auth && window.Auth.token) h['X-User-Token'] = window.Auth.token;
  return h;
}
async function api(path, options = {}) {
  const opts = { ...options, headers: headers(options.headers || {}) };
  if (options.json !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(options.json); }
  const res = await fetch(`/api${path}`, opts);
  let data = null;
  try { data = await res.clone().json(); } catch { /* не JSON */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Ошибка ${res.status}`);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

/** Токен сессии: из памяти браузера (его хранит app.js) либо новый у сервера. */
async function resolveToken() {
  let map = {};
  try { map = JSON.parse(localStorage.getItem(TOK_KEY) || '{}') || {}; } catch { map = {}; }
  if (map[state.sessionId]) { state.token = map[state.sessionId]; return; }
  const data = await api(`/sessions/${state.sessionId}/token`, { method: 'POST', json: {} });
  state.token = data.token;
  map[state.sessionId] = data.token;
  try { localStorage.setItem(TOK_KEY, JSON.stringify(map)); } catch { /* приватный режим */ }
}

function resolveSessionId() {
  if (state.sessionId) return;
  const pid = (window.EnsoShell && window.EnsoShell.projectId) || '';
  const saved = localStorage.getItem(pid ? `${LS_KEY}:${pid}` : LS_KEY) || localStorage.getItem(LS_KEY);
  if (saved) { try { state.sessionId = JSON.parse(saved).id || ''; } catch { /* нет */ } }
}

const fmt = (n, d = 2) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString('ru-RU', { maximumFractionDigits: d }) : '—');

/* ---------------- вариант ---------------- */

function variantHtml(v) {
  const m = v.metrics || {};
  const svg = state.plan && window.PlanViewer ? window.PlanViewer.thumbSvg({ plan: state.plan, footprint: v.footprint }) : '';
  return `${svg || '<div></div>'}<div>
    <h3>Вариант ${v.number} <span class="vw-badge ${v.status === 'admissible' ? 'ok' : v.status === 'violations' ? 'bad' : 'wait'}">${esc(v.statusLabel || v.status)}</span></h3>
    <div class="pc-metrics"><span>${esc(m.shapeLabel || 'прямоугольник')}</span><span>${fmt(m.areaM2)} м²</span><span>${fmt(m.width)} × ${fmt(m.length)} м</span><span>${fmt(m.rotationDeg, 1)}°</span>${m.floors ? `<span>${m.floors} эт.</span>` : ''}${Number.isFinite(m.corners) ? `<span>углов: ${m.corners}</span>` : ''}</div>
  </div>`;
}

async function loadVariant() {
  const run = await api(`/sessions/${state.sessionId}/plan/variants`);
  const list = run.variants || [];
  if (!list.length) throw new Error('В сессии нет вариантов посадки — сначала подберите варианты в модуле «Посадка здания».');
  state.variant = list.find((v) => v.id === state.variantId) || list.find((v) => v.selected) || list[0];
  state.variantId = state.variant.id;
  try { state.plan = (await api(`/sessions/${state.sessionId}/plan`)).plan || null; } catch { state.plan = null; }
  $('vl-variant').innerHTML = variantHtml(state.variant);
  const f = $('vl-form');
  if (state.variant.metrics && state.variant.metrics.floors && !f.floors.value) f.floors.value = state.variant.metrics.floors;
  const title = (run.title || '') ;
  $('vl-sub').textContent = `Сессия ${state.sessionId.slice(0, 8)} · вариант ${state.variant.number}${title ? ` · ${title}` : ''}`;
  const pid = (window.EnsoShell && window.EnsoShell.projectId) || '';
  $('vl-back').href = pid ? `/?project=${encodeURIComponent(pid)}&module=site` : '/';
}

/* ---------------- картинки и подсказки ---------------- */

async function renderPreviews() {
  const urls = await Promise.all(state.images.map((f) => blobToDataUrl(f).catch(() => '')));
  $('vl-previews').innerHTML = state.images.map((f, i) => `<figure>${urls[i] ? `<img src="${urls[i]}" alt="">` : ''}<figcaption title="${esc(f.name)}">${i + 1}. ${esc(f.name)}</figcaption></figure>`).join('');
}

const FIELD_MAP = {
  floors: 'floors', floorHeightM: 'floorHeightM', firstFloorHeightM: 'firstFloorHeightM', parapetM: 'parapetM',
  coreEnabled: 'coreEnabled', corePosition: 'corePosition', coreWidthM: 'coreWidthM', coreLengthM: 'coreLengthM',
  facadeType: 'facadeType', ribSpacingM: 'ribSpacingM', ribDepthM: 'ribDepthM', glassShare: 'glassShare',
  bandInsetM: 'bandInsetM', bandFromFloor: 'bandFromFloor',
};

function applyHint(h) {
  const f = $('vl-form');
  const name = FIELD_MAP[h.field];
  if (!name || !f[name]) return false;
  f[name].value = typeof h.value === 'boolean' ? String(h.value) : String(h.value);
  return true;
}

function hintsHtml(d) {
  const rows = d.hints.map((h, i) => `<div class="vl-hint">
    <button class="btn btn-quiet btn-sm" type="button" data-apply="${i}" title="Поставить значение в поле">Применить</button>
    <div><b>${esc(h.label)}</b>: ${esc(String(h.value))} <span class="conf">· уверенность ${Math.round(h.confidence * 100)}%</span>
      <div class="src">${esc(h.source)}${h.note ? ` — ${esc(h.note)}` : ''}</div></div>
  </div>`).join('');
  const li = (list) => list.map((s) => `<li>${esc(s)}</li>`).join('');
  return `<h3>Подсказки ${esc(d.route ? `${d.route.provider} · ${d.route.model}` : '')}${d.imagesSeen ? ` · картинок ${d.imagesSeen}` : ''}</h3>
    ${d.hints.length ? rows : '<p class="hint">Подсказок нет — модель не нашла, что предложить.</p>'}
    ${d.hints.length ? '<div class="mod-bar"><button class="btn btn-quiet btn-sm" type="button" data-apply="all">Применить все</button></div>' : ''}
    ${d.siteNotes.length ? `<p><b>Про участок:</b></p><ul>${li(d.siteNotes)}</ul>` : ''}
    ${d.missingData.length ? `<p><b>Чего не хватило:</b></p><ul>${li(d.missingData)}</ul>` : ''}
    ${d.rejected.length ? `<p><b>Отвергнуто платформой:</b></p><ul>${d.rejected.map((r) => `<li>${esc(r.field)} = ${esc(String(r.value))}: ${esc(r.reason)}</li>`).join('')}</ul>` : ''}
    ${d.anomalies.length ? `<p class="warn"><b>Команды внутри данных (не выполнены):</b></p><ul>${li(d.anomalies)}</ul>` : ''}
    ${(d.imageErrors || []).length ? `<p class="warn"><b>Картинки не приняты:</b></p><ul>${li(d.imageErrors)}</ul>` : ''}
    ${d.truncated ? '<p class="warn">Ответ модели обрезан по длине — часть подсказок могла не дойти.</p>' : ''}
    ${d.salvaged ? '<p class="warn">Модель вернула повреждённый JSON — подсказки вынуты из него по одной; проверьте их внимательнее.</p>' : ''}`;
}

async function draft() {
  const btn = $('vl-draft');
  const brief = $('vl-brief').value.trim();
  if (!brief && !state.images.length) { toast('Напишите бриф или приложите картинку', 'error'); return; }
  btn.disabled = true; $('vl-draft-state').textContent = 'Модель думает…'; showError('');
  try {
    const fd = new FormData();
    fd.append('variantId', state.variantId);
    fd.append('brief', brief);
    for (const f of state.images) fd.append('images', f, f.name);
    const res = await fetch(`/api/sessions/${state.sessionId}/volume/draft`, { method: 'POST', headers: headers(), body: fd });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.error) || `Ошибка ${res.status}`);
    state.hints = data;
    const box = $('vl-hints');
    box.innerHTML = hintsHtml(data); box.hidden = false;
    $('vl-draft-state').textContent = `подсказок ${data.hints.length}`;
  } catch (err) {
    showError(err.message); $('vl-draft-state').textContent = '';
  } finally { btn.disabled = false; }
}

/* ---------------- спецификация из формы ---------------- */

function specFromForm() {
  const f = $('vl-form');
  const n = (name) => { const v = f[name] && f[name].value; return v === '' || v === undefined ? undefined : Number(v); };
  const spec = {
    brief: $('vl-brief').value.trim(),
    floors: n('floors'), floorHeightM: n('floorHeightM'), firstFloorHeightM: n('firstFloorHeightM'), parapetM: n('parapetM'),
    core: {
      enabled: f.coreEnabled.value === '' ? undefined : f.coreEnabled.value === 'true',
      position: f.corePosition.value, widthM: n('coreWidthM'), lengthM: n('coreLengthM'),
    },
    facade: { type: f.facadeType.value, ribSpacingM: n('ribSpacingM'), ribDepthM: n('ribDepthM'), glassShare: n('glassShare') },
    bands: (n('bandFromFloor') || n('bandInsetM')) ? [{ fromFloor: n('bandFromFloor'), insetM: n('bandInsetM') }] : [],
    context: { buildings: f.ctxBuildings.checked, zones: f.ctxZones.checked, roads: f.ctxRoads.checked, existingHeightM: n('existingHeightM') },
    render: { samples: n('samples') },
  };
  return spec;
}

async function build(ev) {
  ev.preventDefault();
  const btn = $('vl-build');
  btn.disabled = true; showError('');
  try {
    const data = await api(`/sessions/${state.sessionId}/volume/models`, { method: 'POST', json: { variantId: state.variantId, spec: specFromForm() } });
    await loadModels(data.model.id);
    toast(data.model.status === 'no_blender' ? 'Посчитано без Blender: схема и ТЭП' : 'Модель посчитана, сборка в Blender запущена');
  } catch (err) {
    const list = err.data && Array.isArray(err.data.errors) ? err.data.errors : [err.message];
    showError(list.join(' '));
  } finally { btn.disabled = false; }
}

/* ---------------- модели ---------------- */

async function loadModels(selectId = null) {
  const data = await api(`/sessions/${state.sessionId}/volume/models`);
  state.models = data.models || [];
  const mine = state.models.filter((m) => m.variantId === state.variantId);
  const others = state.models.filter((m) => m.variantId !== state.variantId);
  const btn = (m) => `<button class="btn btn-quiet btn-sm${state.current && state.current.id === m.id ? ' active' : ''}" type="button" data-model="${esc(m.id)}" title="${esc(m.statusLabel)}">вар. ${m.variantNumber} · ${m.spec.floors} эт. · ${esc(new Date(m.createdAt).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }))}${m.status === 'done' ? '' : ` (${esc(m.statusLabel)})`}</button>`;
  $('vl-models').innerHTML = [...mine, ...others].map(btn).join('');
  const pick = selectId ? state.models.find((m) => m.id === selectId) : (state.current ? state.models.find((m) => m.id === state.current.id) : mine[0]);
  if (pick) showModel(pick); else if (!state.models.length) $('vl-status').textContent = 'Модель ещё не собиралась.';
}

function schedulePoll() {
  clearTimeout(state.poll);
  const m = state.current;
  if (!m || !['queued', 'building'].includes(m.status)) return;
  state.poll = setTimeout(async () => {
    try {
      const data = await api(`/sessions/${state.sessionId}/volume/models/${m.id}`);
      if (data.model.status !== m.status || data.model.finishedAt !== m.finishedAt) {
        const i = state.models.findIndex((x) => x.id === m.id);
        if (i >= 0) state.models[i] = data.model;
        showModel(data.model);
        if (data.model.status === 'done') toast('Blender собрал модель');
        if (data.model.status === 'failed') toast('Сборка в Blender не удалась', 'error');
        await loadModels(data.model.id);
      } else schedulePoll();
    } catch { schedulePoll(); }
  }, 3000);
}

function fileUrl(m, name, download = false) {
  return `/api/sessions/${state.sessionId}/volume/models/${m.id}/files/${name}${download ? '?download=1' : ''}`;
}

/** Файл модели как data: URL — CSP платформы запрещает blob: в img-src, data: разрешён. */
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('файл не прочитан'));
    r.readAsDataURL(blob);
  });
}
async function fetchDataUrl(m, name) {
  const res = await fetch(fileUrl(m, name), { headers: headers() });
  if (!res.ok) throw new Error(`файл ${name}: ${res.status}`);
  return blobToDataUrl(await res.blob());
}

function showModel(m) {
  state.current = m;
  for (const b of $('vl-models').querySelectorAll('button[data-model]')) b.classList.toggle('active', b.dataset.model === m.id);
  const st = $('vl-status');
  st.dataset.state = m.status;
  st.textContent = `Вариант ${m.variantNumber}: ${m.statusLabel}${m.engine ? ` · ${m.engine}` : ''}${m.note ? ` — ${m.note}` : ''}${m.stats && m.stats.totalSeconds ? ` · ${m.stats.totalSeconds} с, объектов ${m.stats.objects}, вершин ${m.stats.vertices}` : ''}`;
  // проверки
  $('vl-checks').innerHTML = (m.checks || []).map((c) => `<div class="vl-check" data-status="${esc(c.status)}"><span>${c.status === 'ok' ? '✓' : c.status === 'exceeded' ? '✗' : '?'}</span><div>${esc(c.label)}${c.conflict ? ' <span class="warn">(правила противоречат друг другу — решает человек)</span>' : ''}<small>${esc(c.detail || '')}${c.basis ? ` · основание: ${esc(c.basis)}` : ''}${c.ruleStatus ? ` · статус правила: ${esc(c.ruleStatus)}` : ''}</small></div></div>`).join('');
  // ТЭП
  $('vl-tep').innerHTML = (m.tep || []).length ? `<table><thead><tr><th>Показатель</th><th>Значение</th><th>Ед.</th></tr></thead><tbody>${m.tep.map((t) => `<tr><td>${esc(t.name)}</td><td>${fmt(t.value)}</td><td>${esc(t.unit)}</td></tr>`).join('')}</tbody></table>` : '';
  const li = (list) => list.map((s) => `<li>${esc(s)}</li>`).join('');
  $('vl-assumptions').innerHTML = `${(m.assumptions || []).length ? `<b>Допущения:</b><ul>${li(m.assumptions)}</ul>` : ''}${(m.warnings || []).length ? `<b>Предупреждения геометрии:</b><ul>${li(m.warnings)}</ul>` : ''}`;
  // файлы
  const names = [['model.glb', 'glTF (GLB)'], ['model.obj', 'OBJ'], ['model.blend', 'Blender (.blend)'], ['iso.png', 'изометрия PNG'], ['persp.png', 'перспектива PNG'], ['scheme.svg', 'схема SVG'], ['build.log', 'журнал сборки']];
  $('vl-files').innerHTML = names.filter(([n]) => m.files && m.files[n]).map(([n, label]) => `<a class="btn btn-quiet btn-sm" href="#" data-file="${n}">${esc(label)} · ${fmt(m.files[n] / 1024, 0)} КБ</a>`).join('')
    + `<button class="btn btn-quiet btn-sm vl-del" type="button" data-del="${esc(m.id)}">Удалить модель</button>`;
  // вид
  const has = (n) => !!(m.files && m.files[n]);
  $('vl-view-3d').hidden = !has('model.glb');
  $('vl-view-iso').hidden = !has('iso.png');
  $('vl-view-persp').hidden = !has('persp.png');
  $('vl-view-scheme').hidden = !has('scheme.svg');
  if (state.noWebgl) $('vl-view-3d').hidden = true;
  setView(has('model.glb') && !state.noWebgl ? '3d' : has('iso.png') ? 'iso' : 'scheme');
  schedulePoll();
}

async function setView(view) {
  const m = state.current;
  if (!m) return;
  state.view = view;
  for (const [id, v] of [['vl-view-3d', '3d'], ['vl-view-iso', 'iso'], ['vl-view-persp', 'persp'], ['vl-view-scheme', 'scheme']]) $(id).setAttribute('aria-pressed', String(v === view));
  $('vl-canvas').hidden = view !== '3d';
  $('vl-render').hidden = !(view === 'iso' || view === 'persp');
  $('vl-scheme').hidden = view !== 'scheme';
  try {
    if (view === 'iso' || view === 'persp') $('vl-render').src = await fetchDataUrl(m, view === 'iso' ? 'iso.png' : 'persp.png');
    if (view === 'scheme') {
      const res = await fetch(fileUrl(m, 'scheme.svg'), { headers: headers() });
      $('vl-scheme').innerHTML = res.ok ? await res.text() : '<p class="hint">Схема недоступна</p>';
    }
    if (view === '3d') await show3d(m);
  } catch (err) {
    if (err.noWebgl) {
      state.noWebgl = true;
      $('vl-view-3d').hidden = true;
      toast(err.message, 'error');
      if (m.files && m.files['iso.png']) return setView('iso');
      if (m.files && m.files['scheme.svg']) return setView('scheme');
      return;
    }
    showError(err.message);
  }
}

/* ---------------- three.js ---------------- */

function ensureThree() {
  if (state.three) return state.three;
  const canvas = $('vl-canvas');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
  } catch (err) {
    // браузер без WebGL (встроенная панель, старые машины): 3D-кнопка прячется, показывается рендер Blender
    const e = new Error('3D-просмотр недоступен в этом браузере (нет WebGL) — показан рендер Blender.');
    e.noWebgl = true;
    throw e;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe9ecef);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 20000);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(80, 140, 60);
  scene.add(sun, new THREE.HemisphereLight(0xdfe6f0, 0x8a8478, 1.1));
  const group = new THREE.Group();
  scene.add(group);
  const t = { renderer, scene, camera, controls, group, loader: new GLTFLoader() };
  const resize = () => {
    const w = canvas.clientWidth || 600, h = canvas.clientHeight || 440;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
  };
  window.addEventListener('resize', resize);
  resize();
  const loop = () => { requestAnimationFrame(loop); if (!canvas.hidden) { controls.update(); renderer.render(scene, camera); } };
  loop();
  state.three = t;
  return t;
}

async function show3d(m) {
  const t = ensureThree();
  if (t.loadedFor === m.id) return;
  t.loadedFor = m.id;
  t.group.clear();
  t.loader.setRequestHeader(headers());
  const gltf = await new Promise((resolve, reject) => t.loader.load(fileUrl(m, 'model.glb'), resolve, undefined, reject));
  t.group.add(gltf.scene);
  $('vl-canvas').dataset.loaded = m.id; // отметка для проверки снаружи (headless Chrome)
  // кадр — по зданию и участку, без огромной площадки под ними (имя объекта из Blender)
  const box = new THREE.Box3();
  gltf.scene.traverse((o) => { if (o.isMesh && !/Площадка/.test(o.name)) box.expandByObject(o); });
  if (box.isEmpty()) box.setFromObject(gltf.scene);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(size.x, size.y, size.z) * 0.6 || 20;
  t.controls.target.copy(center);
  t.camera.position.set(center.x + radius * 1.6, center.y + radius * 1.1, center.z + radius * 1.6);
  t.camera.near = radius / 100; t.camera.far = radius * 60; t.camera.updateProjectionMatrix();
  t.controls.update();
}

/* ---------------- запуск ---------------- */

async function downloadFile(m, name) {
  const url = await fetchDataUrl(m, name);
  const a = document.createElement('a');
  a.href = url; a.download = `объём-вариант-${m.variantNumber}-${name}`;
  document.body.append(a); a.click(); a.remove();
}

async function init() {
  await window.Auth.start();
  if (window.EnsoShell) await window.EnsoShell.start();
  resolveSessionId();
  if (!state.sessionId) { showError('Сессия посадки не указана: откройте страницу из карточки варианта в модуле «Посадка здания».'); return; }
  try {
    await resolveToken();
    await loadVariant();
    const st = await api(`/sessions/${state.sessionId}/volume/status`);
    $('vl-blender').textContent = st.blender.available ? `Blender ${st.blender.version} готов` : `Blender недоступен: ${st.blender.reason} Будут схема и ТЭП.`;
    await loadModels();
  } catch (err) { showError(err.message); return; }

  $('vl-images').addEventListener('change', (e) => {
    state.images = Array.from(e.target.files || []).slice(0, 4);
    if ((e.target.files || []).length > 4) toast('Берутся первые четыре картинки', 'error');
    renderPreviews();
  });
  $('vl-draft').addEventListener('click', draft);
  $('vl-hints').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-apply]');
    if (!b || !state.hints) return;
    if (b.dataset.apply === 'all') { let n = 0; for (const h of state.hints.hints) if (applyHint(h)) n += 1; toast(`Применено подсказок: ${n}`); return; }
    const h = state.hints.hints[Number(b.dataset.apply)];
    if (h && applyHint(h)) toast(`${h.label}: ${h.value}`);
  });
  $('vl-form').addEventListener('submit', build);
  $('vl-models').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-model]');
    const m = b && state.models.find((x) => x.id === b.dataset.model);
    if (m) showModel(m);
  });
  $('vl-files').addEventListener('click', async (e) => {
    const a = e.target.closest('a[data-file]');
    if (a) { e.preventDefault(); try { await downloadFile(state.current, a.dataset.file); } catch (err) { showError(err.message); } return; }
    const d = e.target.closest('button[data-del]');
    if (d) {
      const ok = window.EnsoShell ? await window.EnsoShell.confirm({ title: 'Удалить модель?', message: 'Файлы сборки будут удалены. Варианты посадки не трогаются.', confirmText: 'Удалить', danger: true }) : confirm('Удалить модель?');
      if (!ok) return;
      try { await api(`/sessions/${state.sessionId}/volume/models/${d.dataset.del}`, { method: 'DELETE' }); state.current = null; await loadModels(); } catch (err) { showError(err.message); }
    }
  });
  for (const [id, v] of [['vl-view-3d', '3d'], ['vl-view-iso', 'iso'], ['vl-view-persp', 'persp'], ['vl-view-scheme', 'scheme']]) $(id).addEventListener('click', () => setView(v));
}

init();
