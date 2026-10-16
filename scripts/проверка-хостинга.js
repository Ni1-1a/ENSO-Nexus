'use strict';
/**
 * Поедет ли Enso-nexus на этом хостинге.
 *
 * Один файл без зависимостей: закинуть на сервер и запустить `node проверка-хостинга.js`.
 * Ничего не устанавливает и не меняет — только смотрит и выносит вердикт.
 *
 * Проверяется ровно то, на чём платформа спотыкается на чужой площадке:
 * версия Node (встроенный node:sqlite появился в 22.5), право писать файлы и
 * держать базу в режиме WAL, разрешён ли запуск сторонних программ, есть ли
 * poppler и LibreDWG, ставится ли Chromium, куда пускают наружу и сколько
 * памяти дают.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const итог = [];
const ЗЕЛ = 'да', КРАС = 'НЕТ', ЖЁЛТ = 'частично';

function проверка(имя, критично, fn) {
  let состояние = КРАС; let подробность = '';
  try {
    const r = fn();
    состояние = r.ok ? ЗЕЛ : (r.частично ? ЖЁЛТ : КРАС);
    подробность = r.текст || '';
  } catch (err) {
    подробность = err.message.slice(0, 120);
  }
  итог.push({ имя, критично, состояние, подробность });
  const метка = состояние === ЗЕЛ ? ' ok ' : состояние === ЖЁЛТ ? ' ~~ ' : ' НЕТ';
  console.log(`[${метка}] ${имя}${подробность ? ` — ${подробность}` : ''}`);
}

console.log('Проверка хостинга под Enso-nexus\n' + '='.repeat(50));

проверка('Node 22.5 или новее', true, () => {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const ok = major > 22 || (major === 22 && minor >= 5);
  return { ok, текст: `версия ${process.versions.node}` };
});

проверка('встроенный node:sqlite', true, () => {
  require('node:sqlite');
  return { ok: true, текст: 'модуль есть' };
});

проверка('база SQLite в режиме WAL', true, () => {
  const { DatabaseSync } = require('node:sqlite');
  const f = path.join(process.cwd(), `.проверка-${process.pid}.db`);
  const db = new DatabaseSync(f);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE t (a TEXT)');
  db.prepare('INSERT INTO t VALUES (?)').run('проверка');
  const n = db.prepare('SELECT COUNT(*) c FROM t').get().c;
  db.close();
  for (const х of ['', '-wal', '-shm']) { try { fs.unlinkSync(f + х); } catch {} }
  return { ok: n === 1, текст: 'запись и чтение работают' };
});

проверка('запись файлов рядом с приложением', true, () => {
  const d = path.join(process.cwd(), '.проверка-каталог');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'x'), 'x');
  fs.rmSync(d, { recursive: true, force: true });
  return { ok: true, текст: process.cwd() };
});

проверка('запуск сторонних программ', true, () => {
  const r = spawnSync(process.execPath, ['-e', 'console.log(1)'], { encoding: 'utf8' });
  return { ok: r.status === 0, текст: r.status === 0 ? 'дочерние процессы разрешены' : 'запрещены — не поедет разбор PDF и DWG' };
});

проверка('poppler (разбор PDF и сканов)', false, () => {
  const найдено = ['pdfinfo', 'pdftotext', 'pdftoppm'].filter((б) => {
    try { execFileSync(б, ['-v'], { stdio: 'ignore' }); return true; } catch { return false; }
  });
  return {
    ok: найдено.length === 3, частично: найдено.length > 0,
    текст: найдено.length ? `есть: ${найдено.join(', ')}` : 'нет — не будет счёта страниц и распознавания сканов',
  };
});

проверка('LibreDWG (чтение DWG)', false, () => {
  try { execFileSync('dwg2dxf', ['--version'], { stdio: 'ignore' }); return { ok: true, текст: 'есть' }; }
  catch { return { ok: false, текст: 'нет — DWG на входе читаться не будет, только DXF' }; }
});

проверка('Chromium для Playwright (чертёж в PNG)', false, () => {
  const домашний = path.join(os.homedir(), '.cache', 'ms-playwright');
  const есть = fs.existsSync(домашний) && fs.readdirSync(домашний).some((d) => d.startsWith('chromium'));
  return { ok: есть, текст: есть ? 'установлен' : 'нет — отчёты останутся в SVG, без растровых картинок' };
});

проверка('память', false, () => {
  const гб = os.totalmem() / 1024 ** 3;
  return { ok: гб >= 2, частично: гб >= 1, текст: `${гб.toFixed(1)} ГБ всего на машине (нужно от 1 ГБ свободных)` };
});

(async () => {
  const цели = [
    ['api.anthropic.com', 'https://api.anthropic.com/v1/models'],
    ['api.moonshot.ai (Kimi)', 'https://api.moonshot.ai/v1/models'],
    ['generativelanguage.googleapis.com (Gemini)', 'https://generativelanguage.googleapis.com/v1beta/models'],
  ];
  console.log('\nИсходящие соединения к облачным моделям:');
  let доступныхПровайдеров = 0;
  for (const [имя, url] of цели) {
    try {
      // 401/403 — это ответ сервера, то есть связь есть; ключ здесь не нужен
      const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
      доступныхПровайдеров++;
      console.log(`[ ok ] ${имя} — отвечает (HTTP ${r.status})`);
    } catch (err) {
      console.log(`[ НЕТ] ${имя} — ${err.message.slice(0, 60)}`);
    }
  }
  // Без локальных моделей на хостинге облако — единственный источник ответа.
  итог.push({
    имя: 'облачные модели достижимы', критично: true,
    состояние: доступныхПровайдеров ? ЗЕЛ : КРАС,
    подробность: доступныхПровайдеров ? `доступно провайдеров: ${доступныхПровайдеров}` : 'наружу не пускают — платформе нечем думать',
  });

  console.log('\n' + '='.repeat(50));
  const провалы = итог.filter((п) => п.критично && п.состояние === КРАС);
  const потери = итог.filter((п) => !п.критично && п.состояние !== ЗЕЛ);
  if (провалы.length) {
    console.log('ВЕРДИКТ: не поедет. Не хватает обязательного:');
    провалы.forEach((п) => console.log(`  · ${п.имя}`));
    console.log('\nЭто чинится только сменой площадки — нужен VPS, а не виртуальный хостинг.');
  } else if (потери.length) {
    console.log('ВЕРДИКТ: поедет с потерями. Работать не будет:');
    потери.forEach((п) => console.log(`  · ${п.имя} — ${п.подробность}`));
    console.log('\nОстальное — вход, проекты, база знаний, облачные модели, отчёты — работает.');
  } else {
    console.log('ВЕРДИКТ: поедет полностью.');
  }
  console.log('\nОтдельно проверьте в панели хостинга: живёт ли процесс Node постоянно');
  console.log('или его гасят по простою. Анализ идёт минутами, и убитый процесс обрывает работу.');
})();
