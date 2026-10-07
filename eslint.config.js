'use strict';
/**
 * ESLint — единый стиль кода (политика CD-7, CH-16). Без сборки: конфигурация
 * плоская, правила — eslint:recommended плюс именование (CD-6, CH-15).
 * Сервер — Node 22, CommonJS; public/ — браузер без модулей.
 */
const js = require('@eslint/js');

const NODE_GLOBALS = {
  require: 'readonly', module: 'writable', exports: 'writable', __dirname: 'readonly', __filename: 'readonly',
  process: 'readonly', Buffer: 'readonly', console: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
  setInterval: 'readonly', clearInterval: 'readonly', setImmediate: 'readonly', clearImmediate: 'readonly',
  fetch: 'readonly', AbortSignal: 'readonly', AbortController: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
  TextEncoder: 'readonly', TextDecoder: 'readonly', structuredClone: 'readonly', queueMicrotask: 'readonly',
  performance: 'readonly', crypto: 'readonly', Blob: 'readonly', FormData: 'readonly', Headers: 'readonly',
  Request: 'readonly', Response: 'readonly', WebSocket: 'readonly', globalThis: 'readonly', File: 'readonly',
};
const BROWSER_GLOBALS = {
  window: 'readonly', document: 'readonly', navigator: 'readonly', location: 'readonly', history: 'readonly',
  localStorage: 'readonly', sessionStorage: 'readonly', fetch: 'readonly', console: 'readonly', alert: 'readonly',
  confirm: 'readonly', prompt: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly',
  clearInterval: 'readonly', requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', URL: 'readonly',
  URLSearchParams: 'readonly', FormData: 'readonly', Blob: 'readonly', File: 'readonly', FileReader: 'readonly',
  AbortController: 'readonly', AbortSignal: 'readonly', Headers: 'readonly', Request: 'readonly', Response: 'readonly',
  Event: 'readonly', CustomEvent: 'readonly', KeyboardEvent: 'readonly', MouseEvent: 'readonly', DOMParser: 'readonly',
  Image: 'readonly', HTMLElement: 'readonly', Element: 'readonly', Node: 'readonly', NodeList: 'readonly',
  MutationObserver: 'readonly', ResizeObserver: 'readonly', IntersectionObserver: 'readonly', matchMedia: 'readonly',
  getComputedStyle: 'readonly', scrollTo: 'readonly', scroll: 'readonly', innerWidth: 'readonly', innerHeight: 'readonly',
  devicePixelRatio: 'readonly', performance: 'readonly', crypto: 'readonly', structuredClone: 'readonly',
  queueMicrotask: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly', WebSocket: 'readonly',
  Intl: 'readonly', globalThis: 'readonly', self: 'readonly', THREE: 'readonly', EnsoShell: 'writable', Auth: 'writable',
  Option: 'readonly', CSS: 'readonly', XMLHttpRequest: 'readonly', FragChat: 'readonly', module: 'writable',
};

// допустимые короткие имена и сокращения — словарь, раздел 4 (CH-15)
const SHORT_OK = ['i', 'j', 'k', 'n', 'x', 'y', 'z', 'e', 'r', 'h', '$', '_', 'a', 'b', 'c', 'd', 'p', 's', 't', 'v', 'w', 'm', 'q', 'f', 'g', 'id', 'db', 'kb', 'tz', 'ai', 'ui', 'fs', 'pg', 'os', 'ok', 'at', 'to', 'in', 'el', 'fn', 'rx', 'ms', 'dx', 'dy', 'px', 'py', 'u', 'l', 'o'];

module.exports = [
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  {
    ignores: ['node_modules/**', 'public/vendor/**', 'public/models/**', 'data/**', 'logs/**', 'backups/**', 'нормоконтроль/**', 'библиотека-промптов/**', '.revizor/**'],
  },
  js.configs.recommended,
  {
    files: ['server/**/*.js', 'scripts/**/*.js', 'tests/**/*.js', 'eslint.config.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: NODE_GLOBALS },
  },
  {
    files: ['public/**/*.js', 'scripts/feature-template/page.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'script', globals: BROWSER_GLOBALS },
  },
  {
    // страницы на ES-модулях (<script type="module">): виртуальный офис и объём здания
    files: ['public/**/*.mjs', 'public/office*.js', 'public/volume.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: BROWSER_GLOBALS },
  },
  {
    // скрипты, которые управляют браузером через Playwright: внутри page.evaluate живут window и document
    files: ['scripts/office-audit.js', 'scripts/office-frames.js', 'scripts/revizor/screens.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: { ...NODE_GLOBALS, ...BROWSER_GLOBALS } },
  },
  {
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'id-length': ['warn', { min: 3, exceptions: SHORT_OK, properties: 'never' }],
      'prefer-const': 'warn',
      eqeqeq: ['warn', 'smart'],
      'no-var': 'error',
    },
  },
];
