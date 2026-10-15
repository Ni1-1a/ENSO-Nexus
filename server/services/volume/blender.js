'use strict';
/**
 * Запуск Blender без окна для сборки объёмной модели.
 *
 * Blender здесь — исполнитель геометрии, как AutoCAD для чертежа: платформа
 * считает полигоны и высоты сама (services/volume/spec.js), а Blender
 * выдавливает их, рендерит и выгружает glTF/OBJ/.blend (build.py).
 *
 * Бинарник ищется по BLENDER_BIN, затем в стандартных местах macOS и Linux.
 * Нет Blender — честное «недоступен» с причиной, а не падение: объём без него
 * всё равно считается, изометрия рисуется кодом, нет только рендера и 3D-файлов.
 * Запуск — execFile, не shell; один процесс за раз (очередь в volume/index.js).
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const config = require('../../config');

const SCRIPT = path.join(__dirname, 'build.py');

const CANDIDATES = [
  '/Applications/Blender.app/Contents/MacOS/Blender',
  '/usr/bin/blender',
  '/usr/local/bin/blender',
  '/snap/bin/blender',
  '/opt/blender/blender',
];

let cached = null; // {at, status}
const CACHE_MS = 5 * 60 * 1000;

function findBinary() {
  const list = [config.blenderBin, ...CANDIDATES].filter(Boolean);
  for (const bin of list) {
    try { fs.accessSync(bin, fs.constants.X_OK); return bin; } catch { /* дальше */ }
  }
  // PATH: без shell — перебираем каталоги сами
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'blender');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* дальше */ }
  }
  return null;
}

function run(bin, args, { timeoutMs, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', BLENDER_USER_CONFIG: '', LANG: 'C.UTF-8' },
    }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(err.killed ? `Blender не уложился в ${Math.round(timeoutMs / 1000)} с и был остановлен`
          : `Blender завершился с ошибкой: ${lastLine(stderr) || lastLine(stdout) || err.message}`);
        e.stdout = String(stdout || ''); e.stderr = String(stderr || ''); e.killed = !!err.killed;
        return reject(e);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (signal) signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
  });
}

function lastLine(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const ours = lines.filter((l) => l.includes('[volume] ОШИБКА'));
  return (ours.length ? ours[ours.length - 1] : lines[lines.length - 1] || '').replace(/^\[volume\] /, '').slice(0, 400);
}

/** Доступность и версия: кэш на пять минут, чтобы не запускать Blender на каждый запрос состояния. */
async function status({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.status;
  const bin = findBinary();
  let st;
  if (!bin) {
    st = { available: false, bin: '', version: '', reason: 'Blender не найден: укажите путь в BLENDER_BIN или установите Blender (macOS — /Applications, Linux — apt install blender).' };
  } else {
    try {
      const { stdout } = await run(bin, ['--version'], { timeoutMs: 60000 });
      const m = stdout.match(/Blender\s+([\d.]+)/);
      st = { available: true, bin, version: m ? m[1] : 'неизвестна', reason: '' };
    } catch (err) {
      st = { available: false, bin, version: '', reason: `Blender найден (${bin}), но не запускается: ${err.message}` };
    }
  }
  cached = { at: Date.now(), status: st };
  return st;
}

/**
 * Сборка: payload → папка с iso.png, persp.png, model.glb, model.obj, model.blend, stats.json, build.log.
 * @returns {{files: object, stats: object, log: string}}
 */
async function build({ payload, outDir, signal = null }) {
  const st = await status();
  if (!st.available) throw new Error(st.reason);
  fs.mkdirSync(outDir, { recursive: true });
  const payloadPath = path.join(outDir, 'payload.json');
  fs.writeFileSync(payloadPath, JSON.stringify(payload));
  const args = ['-b', '--factory-startup', '--python', SCRIPT, '--', payloadPath, outDir];
  let out;
  try {
    out = await run(st.bin, args, { timeoutMs: config.blenderTimeoutMs, signal });
  } catch (err) {
    fs.writeFileSync(path.join(outDir, 'build.log'), `${err.stdout || ''}\n${err.stderr || ''}`);
    throw err;
  }
  const logText = `${out.stdout}\n${out.stderr}`;
  fs.writeFileSync(path.join(outDir, 'build.log'), logText);
  const statsPath = path.join(outDir, 'stats.json');
  if (!fs.existsSync(statsPath)) throw new Error(`Blender отработал, но stats.json не записан: ${lastLine(logText)}`);
  const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  const files = {};
  for (const name of ['iso.png', 'persp.png', 'model.glb', 'model.obj', 'model.mtl', 'model.blend']) {
    const p = path.join(outDir, name);
    if (fs.existsSync(p)) files[name] = fs.statSync(p).size;
  }
  if (!files['model.glb']) throw new Error('Blender не выгрузил model.glb');
  return { files, stats, log: logText.split('\n').filter((l) => l.includes('[volume]')).join('\n') };
}

module.exports = { status, build, findBinary, SCRIPT };
