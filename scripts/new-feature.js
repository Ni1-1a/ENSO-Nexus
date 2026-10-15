#!/usr/bin/env node
'use strict';
/**
 * Генератор заготовки новой функции (этап 2 политики, правило CD-5).
 *
 *   node scripts/new-feature.js <slug> "<Название>" [--owner "Фамилия Имя"] [--prompt] [--root <dir>] [--dry-run]
 *
 * Создаёт по эталону модуля «Вопрос по нормам»:
 *   docs/features/<slug>/FEATURE.md      паспорт (13 разделов, статус «Замысел»)
 *   docs/modules/<slug>.md               история решений модуля
 *   public/<slug>.html | .js | .css      страница с каркасом, tokens.css и четырьмя состояниями
 *   server/routes/<slug>.js              маршруты /api/<slug>/*
 *   server/services/<slug>/index.js      служба: таблица <slug>_items, фон, доступ по проекту
 *   tests/<slug>.test.js                 тесты правил платформы
 *   prompts/<slug>-run.md                только с --prompt (иначе файл без читателя уронит тест промтов)
 *
 * Существующие файлы не трогает: если хоть один из путей занят — останавливается.
 * Подсказка про prompts.load собирается из кусков: тест промтов сканирует scripts/.
 * Что подключить руками, печатает в конце. Без зависимостей, Node 22.
 */
const fs = require('fs');
const path = require('path');

const TEMPLATE_DIR = path.join(__dirname, 'feature-template');

function fail(msg) {
  console.error(`Ошибка: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { slug: '', name: '', owner: '', prompt: false, root: '', dryRun: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owner') out.owner = argv[++i] || '';
    else if (a === '--root') out.root = argv[++i] || '';
    else if (a === '--prompt') out.prompt = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '-h' || a === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
    else rest.push(a);
  }
  [out.slug, out.name] = rest;
  return out;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.slug || !args.name) fail('нужны slug и название: node scripts/new-feature.js <slug> "<Название>"');
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(args.slug)) fail('slug — строчные латинские буквы, цифры и дефис, от 2 до 31 знака, с буквы');
  if (args.slug === 'tokens' || args.slug === 'shell' || args.slug === 'styles' || args.slug === 'index') fail(`slug «${args.slug}» занят общими файлами`);
  const root = path.resolve(args.root || path.join(__dirname, '..'));
  const table = `${args.slug.replace(/-/g, '_')}_items`;
  const vars = {
    __SLUG__: args.slug,
    __NAME__: args.name,
    __TABLE__: table,
    __DATE__: today(),
    __OWNER__: args.owner || '<владелец не назван>',
    __TESTNAME__: `Тест-${args.slug}`,
  };
  const render = (file) => {
    let text = fs.readFileSync(path.join(TEMPLATE_DIR, file), 'utf8');
    for (const [k, v] of Object.entries(vars)) text = text.split(k).join(v);
    return text;
  };
  const passport = () => {
    const tpl = fs.readFileSync(path.join(root, 'docs', 'features', '_template', 'FEATURE.md'), 'utf8');
    return tpl.split('{{НАЗВАНИЕ}}').join(args.name).split('{{SLUG}}').join(args.slug)
      .split('{{ВЛАДЕЛЕЦ}}').join(vars.__OWNER__).split('{{ДАТА}}').join(vars.__DATE__);
  };

  const files = [
    [path.join('docs', 'features', args.slug, 'FEATURE.md'), passport],
    [path.join('docs', 'modules', `${args.slug}.md`), () => render('module.md')],
    [path.join('public', `${args.slug}.html`), () => render('page.html')],
    [path.join('public', `${args.slug}.js`), () => render('page.js')],
    [path.join('public', `${args.slug}.css`), () => render('page.css')],
    [path.join('server', 'routes', `${args.slug}.js`), () => render('route.js')],
    [path.join('server', 'services', args.slug, 'index.js'), () => render('service.js')],
    [path.join('tests', `${args.slug}.test.js`), () => render('test.js')],
  ];
  if (args.prompt) files.push([path.join('prompts', `${args.slug}-run.md`), () => render('prompt.md')]);

  for (const need of ['docs/features/_template/FEATURE.md', 'public/tokens.css', 'server/app.js']) {
    if (!fs.existsSync(path.join(root, need))) fail(`в корне ${root} нет ${need} — это не репозиторий платформы или не пройден этап 2`);
  }
  const busy = files.map(([rel]) => rel).filter((rel) => fs.existsSync(path.join(root, rel)));
  if (busy.length) fail(`уже существуют, ничего не создано:\n  ${busy.join('\n  ')}`);

  for (const [rel, make] of files) {
    const abs = path.join(root, rel);
    const text = make();
    if (args.dryRun) { console.log(`[dry-run] ${rel} (${text.length} знаков)`); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    console.log(`создан  ${rel}`);
  }

  console.log(`
Заготовка функции «${args.name}» (${args.slug}) готова. Руками, по политике:
  1. server/app.js — подключить роутер (CD-5):
       app.use('/api/${args.slug}', logErrorResponses, require('./routes/${args.slug}').router);
  2. public/shell.js — добавить модуль в список MODULES (имя, подпись, href '/${args.slug}.html').
  3. server/services/projects.js — строка сводки: require('./${args.slug}').summary(id) (по желанию).${args.prompt ? `
  4. prompts/README.md — строка о prompts/${args.slug}-run.md и вызов ${'prompts.load' + "('" + args.slug + "-run')"} в службе (AG-1).` : ''}
  5. Заполнить паспорт docs/features/${args.slug}/FEATURE.md: разделы 2, 3, 5, 8, 9, 11, 12 — автор.
  6. Прогнать: node --test tests/${args.slug}.test.js  (работает и до шага 1).
  7. Перед публикацией — /release-gate (RL-1).`);
}

main();
