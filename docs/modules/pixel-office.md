# «Пиксельный офис» — агенты как сотрудники здания (2026-10-08)

Скрытая страница платформы по ТЗ владельца от 08.10.2026: все агенты Claude Code из папки Work и агенты платформы показаны как сотрудники офисного здания в разрезе — пять этажей, лифт, холл с директором. Паспорт — `docs/features/pixel-office/FEATURE.md`, решения по архитектуре — `docs/adr/0002-pixel-office-agent-sdk-and-own-db.md`. Это отдельная вещь от 3D «Виртуального офиса» (`office.html`): общих данных и кода нет.

## Решения владельца (из ТЗ и ответов на открытые вопросы)

- Адрес — скрытый маршрут `OFFICE_PATH` (по умолчанию `/office`), без входа и PIN; защита — noindex, robots.txt, отсутствие ссылок, лимиты. Домен — `.com` (на `.ru` Claude закрыт правилом доменов).
- Сканер обходит только папку Work на маке; на сервере — папку платформы (`OFFICE_SCAN_ROOTS`).
- Запуск из офиса — только для агентов на сервере; агенты мака видны, «Запустить» у них неактивна с пояснением.
- Лимиты: запусков в час и недельный потолок расхода («объём подписки Max в неделю») — `OFFICE_RUNS_PER_HOUR`, `OFFICE_WEEKLY_TOKENS`, `OFFICE_WEEKLY_USD`; значения по умолчанию 20 и 50 млн токенов — оценка, уточняет владелец.
- Список «мозгов» — все модели Claude по справочнику claude.com на 08.10.2026 (`server/services/pixel-office/office-config.json`, 12 моделей, короткие имена opus/sonnet/haiku/fable раскрываются в полные идентификаторы).
- Финансовый копилот в папке Work не найден (поиск по «финанс», «копилот», «copilot», «budget» — ничего); правило этажа 2 заведено впрок, этаж пуст.
- Агенты n8n и локальные модели — следующий источник (поле `source` реестра открыто: `claude-code`, `claude-code-session`, `platform`, `director`).
- Пиксельная графика — процедурная, своя: облик персонажа детерминированно из идентификатора агента, растровый шрифт 5×7 с кириллицей, палитра 32 цвета.

## Устройство

- `server/services/pixel-office/` — `db.js` (своя SQLite `data/pixel-office.db`, таблицы `pixel_office_*`), `scanner.js` (снимок: агенты `.claude/agents/*.md`, навыки, команды, MCP, «рабочее место Claude Code» на репозиторий; даты из git), `floors.js` (этажи и правила из `office-config.json`), `registry.js` (снимки, overrides, состояния, запись модели в файл), `runs.js` (журнал, лимиты), `runner.js` (Claude Agent SDK: `query({ options: { agent, cwd, model, resume } })`, поток событий, прерывание), `chat.js` (справка через `plainCall` с `onText`, директор через `structuredCall` по схеме; ошибки провайдера — по-русски), `index.js` (инициализация, сканер сервера по расписанию и `fs.watch`).
- `server/routes/pixel-office.js` — страница с `X-Robots-Tag`, API, SSE (`text/event-stream`, `X-Accel-Buffering: no`), канал машин по ключу, `robots.txt`.
- `public/pixel-office.html|js|css`, `pixel-office-scene.js` (фасад, этаж, лифт, зум, горячие области), `pixel-office-sprites.js` (палитра, персонажи, интерьер), `pixel-office-font.js` (растровый шрифт).
- `scripts/office/scan.js` (сканер мака → ingest, отложенные записи модели), `hook.js` (хуки Claude Code → журнал, очередь на диске), `office-client.js`, `scan.config.json`.
- `prompts/pixel-office-help.md`, `prompts/pixel-office-director.md`.

## Грабли живого прогона 08.10.2026

- Счёт Anthropic API пуст: справка через Claude по ключу отвечает 400 «credit balance is too low» — платформа теперь показывает это по-русски через `humanizeProviderError`; проверка справки и директора — на локальной модели LM Studio, запуск агента — режимом `OFFICE_RUNNER_AUTH=cli`.
- Холст в скрытой обёртке имеет ширину 0: масштаб пересчитывается при первом снимке данных (`scene.setData` → `applyView`).
- В превью-вкладке `requestAnimationFrame` замедлен — анимация лифта на снимках застаёт переход; проверять состояние через `window.__pixelOffice.scene.view`.
- `launchd` не читает `~/Desktop` (TCC), поэтому сканер мака живёт в хуках Claude Code (`SessionStart`), а не в расписании.
- В тестах дочерние процессы (хук, сканер) запускаются асинхронно: сервер живёт в том же процессе и обязан отвечать ребёнку; живой LM Studio на машине разработчика отрезан `LOCAL_AI_BASE_URL=http://127.0.0.1:9/v1`.
