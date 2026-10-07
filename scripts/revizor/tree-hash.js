'use strict';
/**
 * Хеш дерева кода без каталога отчётов (CH-21, RL-1). Один и тот же скрипт на
 * маке и на сервере: берёт дерево коммита (или индекса), выбрасывает
 * .revizor/reports и считает sha1 по списку «режим путь blob», как git ls-tree.
 *
 *   node scripts/revizor/tree-hash.js            # HEAD
 *   node scripts/revizor/tree-hash.js --index    # индекс (что будет закоммичено)
 *   node scripts/revizor/tree-hash.js <коммит>   # любой коммит или дерево
 *
 * Любое изменение кода даёт другой хеш — прежний вердикт недействителен.
 * Не берётся рабочее дерево без индекса: вердикт относится к тому, что
 * уходит в пуш, а не к незакоммиченным правкам.
 */
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');

const EXCLUDE = /^\.revizor\/reports\//;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Хеш дерева: ref — коммит/дерево, 'INDEX' — индекс. */
function treeHash(ref = 'HEAD', cwd = process.cwd()) {
  let tree = ref;
  if (ref === 'INDEX') tree = git(['write-tree'], cwd).trim();
  const list = git(['ls-tree', '-r', '--full-tree', tree], cwd)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      // "<mode> <type> <blob>\t<path>"
      const tab = line.indexOf('\t');
      const [mode, , blob] = line.slice(0, tab).split(' ');
      return { mode, blob, path: line.slice(tab + 1) };
    })
    .filter((e) => !EXCLUDE.test(e.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = crypto.createHash('sha1');
  for (const e of list) h.update(`${e.mode} ${e.path} ${e.blob}\n`);
  return h.digest('hex');
}

module.exports = { treeHash };

if (require.main === module) {
  const arg = process.argv[2];
  const ref = !arg ? 'HEAD' : arg === '--index' ? 'INDEX' : arg;
  try {
    process.stdout.write(treeHash(ref) + '\n');
  } catch (err) {
    console.error(`Не удалось посчитать хеш дерева для ${ref}: ${err.message.split('\n')[0]}`);
    process.exit(2);
  }
}
