#!/usr/bin/env node
'use strict';
/**
 * Подключает git-хуки репозитория (scripts/git-hooks: pre-push, commit-msg)
 * через core.hooksPath — у каждого, кто клонировал репозиторий (RL-1, CD-9).
 * Запускается из npm prepare при npm install; без каталога .git (сервер,
 * архив) молча выходит.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..');
if (!fs.existsSync(path.join(root, '.git'))) process.exit(0);
try {
  execFileSync('git', ['config', 'core.hooksPath', 'scripts/git-hooks'], { cwd: root, stdio: 'ignore' });
  console.log('git-хуки подключены: core.hooksPath = scripts/git-hooks (pre-push, commit-msg)');
} catch (err) {
  console.warn(`git-хуки не подключены: ${err.message}`);
}
