'use strict';
/**
 * Встроенные агенты Claude Code для пиксельного офиса — сидят в холле (решение
 * владельца 09.10.2026). Определения встроены в сам Claude Code, в файлах их нет,
 * поэтому список держится здесь. Модуль без зависимостей: его читают и сервер
 * (реестр), и хук журнала на маке (scripts/office/hook.js).
 */
const BUILTIN_AGENTS = [
  { name: 'general-purpose', purpose: 'Агент общего назначения для многошаговых задач', description: 'Исследует сложные вопросы, ищет код и выполняет многошаговые задачи, когда нужный файл или ответ не находится с первой попытки.', tools: ['все инструменты'] },
  { name: 'Explore', purpose: 'Быстрый поиск по коду только на чтение', description: 'Широкий поиск по многим файлам, папкам и соглашениям об именах, когда нужен вывод, а не содержимое файлов. Читает фрагменты, ничего не правит.', tools: ['все, кроме Agent, Edit, Write, NotebookEdit'] },
  { name: 'Plan', purpose: 'Архитектор: план реализации', description: 'Проектирует план реализации задачи: шаги, ключевые файлы и архитектурные компромиссы. Только читает, ничего не правит.', tools: ['все, кроме Agent, Edit, Write, NotebookEdit'] },
  { name: 'claude-code-guide', purpose: 'Справочник по Claude Code, Agent SDK и Claude API', description: 'Отвечает на вопросы о возможностях Claude Code (хуки, команды, MCP, настройки), Claude Agent SDK и Claude API, сверяясь с документацией.', tools: ['Bash', 'Read', 'WebFetch', 'WebSearch'] },
  { name: 'statusline-setup', purpose: 'Настройка строки состояния Claude Code', description: 'Настраивает строку состояния Claude Code в файлах настроек.', tools: ['Read', 'Edit'] },
  { name: 'claude', purpose: 'Агент по умолчанию для любой задачи', description: 'Универсальный агент для задач, которые не подходят более узкому агенту.', tools: ['все инструменты'] },
];

function builtinId(name) {
  return `b-${String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`;
}

module.exports = { BUILTIN_AGENTS, builtinId };
