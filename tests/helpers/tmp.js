'use strict';
/**
 * Удаление временной папки тестов.
 *
 * На Windows открытая база SQLite (node:sqlite) держит файл до конца процесса,
 * и `fs.rmSync` отвечает EPERM в хуке `after`. Папка лежит во временном каталоге
 * системы, поэтому после нескольких попыток её можно оставить — на результат
 * тестов это не влияет. На macOS и Linux поведение прежнее: любая ошибка
 * удаления остаётся ошибкой.
 */
const fs = require('fs');

function rmTemp(target) {
  if (!target) return;
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'ENOTEMPTY');
    if (process.platform === 'win32' && transient) {
      console.warn(`[tests] временная папка оставлена (${err.code}, файл занят процессом на Windows): ${target}`);
      return;
    }
    throw err;
  }
}

module.exports = { rmTemp };
