# API — Enso-nexus

<!-- паспорт документа -->

| Поле | Значение |
|---|---|
| Тип | Справочник |
| Статус | действует |
| Дата | 09.10.2026 |
| Владелец | Никита (владелец платформы) |
| Относится к | enso-platform |

## Кратко

Базовый путь: `/api`. Ответы — JSON (кроме скачивания файлов). Ошибка всегда
`{ "error": "текст" }`, stack trace клиенту не уходит. Тело JSON — до 256 КБ
(маршруты с текстом документа в модулях принимают до 2 МБ).

Роутеры (`server/app.js`): `/api/projects`, `/api/tz`, `/api/doccheck`,
`/api/normo`, `/api/gge`, `/api/akty`, `/api/dataset` и общий `/api`
(`routes/api.js`: вход, сессии посадки здания, статистика).

## Два токена — два заголовка

| Заголовок | Что это | Где нужен |
|---|---|---|
| `X-User-Token: <64 hex>` | токен человека; выдаёт `POST /api/auth/enter` | модули, проекты, статистика, создание сессии |
| `Authorization: Bearer <64 hex>` | токен сессии посадки здания; выдаёт `POST /api/sessions` | всё под `/api/sessions/:id/…` |

Ключи не смешиваются: в `Authorization` живёт только токен сессии, токен
человека всегда в `X-User-Token`. Маршруты сессии проверяют её токен; те, что
меняют данные или тратят модель, дополнительно требуют права на сессию
(`sessionOwner`) — тот же круг, что у любой записи модуля: хозяин сессии, автор
проекта платформы, в котором она заведена, и владелец платформы. Чужой человек
с верным токеном сессии получает `403`; сессия в мягко удалённом проекте на
S+U — `404 { error: "Проект не найден" }` всем, включая хозяина (читается по
токену, токен выдаётся); сессия без хозяина (заведена до появления входа)
закрепляется за первым вошедшим. Текстовые поля тела (`text`, `title`,
`aiProvider`, `aiModel`, `instruction`, `answer`, `note`, `question`) — только
строки, иначе `400 { error: "Поле … должно быть строкой" }`.

Обозначения в таблицах: **U** — `X-User-Token` одобренного человека;
**S** — `Authorization: Bearer` токен сессии; **S+U** — токен сессии и её
хозяин; **—** — без заголовков. `REQUIRE_LOGIN=0` снимает проверку **U** целиком.

## Вход

Пароля нет: человек называет фамилию и имя. Режим регистрации живёт в
`users.json`: `free` — вход сразу, `approval` — сначала владелец ставит
человеку `"approved": true`.

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/api/auth/state` | `{ requireLogin, registration, pin, testLogin }` — нужен ли вход, режим регистрации, ПИН-код, разрешён ли тестовый вход | — |
| POST | `/api/auth/test` | тестовый вход без ФИО и ПИН-кода: `{ deviceId? }` → `{ status: "active", token, user }`; гость заводится на устройство. Только при `TEST_LOGIN=1`, иначе `404` | — |
| POST | `/api/auth/enter` | `{ lastName, firstName, pin, deviceId? }` → `{ status: "active", token, user }`, либо `{ status: "pending", message }`, либо `400 { status: "invalid", error }` (в том числе когда фамилия или имя — не строка). ПИН-код — строка из 4–8 цифр: при первом входе запоминается, дальше сверяется; без него или с негодным — `400 { status: "pin-required" }` (одинаково для нового и известного имени), неверный — `401 { status: "pin-wrong" }`, после пяти неверных подряд — `429 { status: "locked" }` на 15 минут. Сброс — стереть `pinHash` у человека в `users.json`. `LOGIN_PIN=0` возвращает вход по одному имени (только отладка). Лимит попыток — `RATE_LIMIT_AUTH` | — |
| GET | `/api/auth/me` | кто вошёл: `{ status: "active" \| "pending", user }`; без токена `401 { needLogin: true }` | U (любой статус) |
| POST | `/api/auth/logout` | отозвать токен → `{ ok }` | U |

Статусы человека: **pending** — заявка подана, ждёт одобрения; **approved** —
доступ открыт. Маршруты с **U** отвечают `401 { needLogin: true }` без токена
и `403 { status: "pending" }` до одобрения. Облачные модели, «Датасет» и чужая
статистика зависят от флагов в `users.json` (`cloudAi`, `dataset`, `owner`,
`statsAll`).

## Служебное

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/api/health` | состояние сервера: `aiMode` (`live`/`local`/`mock`), `model`, `localBundle { text, vision }`, `promptVersion` (сейчас `1.4.0`), `providers[]` (список зависит от того, кто спрашивает и с какого домена), `kbBases[]`, `kb`, `dataset.allowed`, `limits` | — (U необязателен) |
| GET | `/api/cad/status` | доступна ли выгрузка DWG (AutoCAD или конвертер) | — |
| GET | `/api/placement/criteria` | критерии отбора вариантов посадки | — |
| GET | `/api/critical-objects` | база критических объектов по классам | — |
| POST | `/api/critical-objects` | добавить класс объекта в базу | U |
| GET | `/api/workplan/default.xlsx` | стандартный порядок работы (Excel) — доступен до создания сессии | — |

Пример `/api/health` (сокращённо):
```json
{ "ok": true, "aiMode": "local", "model": "qwen/qwen3.8-27b",
  "localBundle": { "text": "qwen/qwen3.8-27b", "vision": "qwen/qwen3-vl-30b" },
  "promptVersion": "1.4.0",
  "providers": [{ "id": "lmstudio", "label": "LM Studio (локально)", "available": true, "models": ["…"] }],
  "kbBases": [{ "id": "main", "label": "Общая база" }, { "id": "verified", "label": "Верифицировано (разбор по пунктам и таблицам)" }],
  "limits": { "maxFileSizeMb": 25, "maxTotalUploadMb": 60, "maxFiles": 10, "visionMaxPages": 50,
              "allowedExtensions": ["pdf","dwg","dxf","docx","txt","md","json","csv","png","jpg","jpeg"],
              "maxMessageLength": 4000, "sessionTtlHours": 72,
              "uploadTotalMb": 200, "zipEntryMb": 50, "docCharLimit": 1500000 } }
```

## Провайдеры и базы знаний

Идентификаторы провайдеров (`services/ai/registry.js`) — они же в `providers`
у `/api/health` и в `aiProvider` настроек сессии и модулей: `claude`, `chatgpt`,
`gemini`, `kimi`, `gigachat`, `yandexgpt`, `lmstudio`, `demo`. Пустая строка —
маршрут сервера по умолчанию. `ollama` и `openai-compat` в реестре есть, но в
пикер не попадают — скрытый маршрут. Недоступный провайдер → `400` с причиной:
нет ключа, облако закрыто этому человеку (`cloudAi`, `CLOUD_AI_OPEN_PROVIDERS`)
или этому домену (`CLOUD_AI_HOSTS`: Claude, ChatGPT и Gemini живут только на `.com`).

Базы знаний (`kbBases`, поле `kbChoice`): `main` — общая (`KB_DIR`), `verified` —
«Верифицировано», разбор по пунктам и таблицам (`KB_VERIFIED_DIR`; подключается,
только если каталог существует). База Гриши из выбора убрана.

## Проекты платформы — `/api/projects`

Проект — единица работы, внутри которой живут модули (порядок: 1 Анализ ТЗ →
2 Посадка здания → 3 Проверка документа → 4 Нормоконтроль → 5 Контроль ГГЭ →
6 Акты). Списки модулей фильтруются `?project=<id>`, создание принимает
`projectId` (у нормоконтроля — `platformProjectId`). Пустой `projectId`
означает проект «Ранние работы» (`id = "legacy"`) — туда же при старте
переезжает всё, что заведено до появления проектов. Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/projects` | `{ projects: [{ id, name, full_name, client, stage, note, created_by_name, created_at, updated_at, summary }] }` |
| POST | `/api/projects` | `{ name, fullName?, client?, stage?, note? }` → `201 { project }` |
| GET | `/api/projects/:id` | `{ project }` со сводкой |
| PATCH | `/api/projects/:id` | правка тех же полей → `{ project }` |
| DELETE | `/api/projects/:id` | мягкое удаление → `{ ok }`; сущности модулей остаются |
| POST | `/api/projects/:id/marks` | `{ module: "gge" \| "akty", note? }` — отметка прогона модуля без хранения; `module` и `note` — строки, иначе `400` |

`summary` считает сервер, по строке на модуль (`tz`, `site`, `doc`, `normo`,
`gge`, `akty`): `{ state: "none" \| "ok" \| "warn" \| "bad" \| "run" \| "off", count, line, at }`.
`off` — база нормоконтроля недоступна. Модуль без единого прогона — `none`
(«N проверок · без прогона»), дальше по последнему прогону: `done` → `ok`,
`failed` → `bad`, идёт → `run`. У нормоконтроля `at` — последняя загрузка
версии или заведение комплекта.

**Свои проекты.** У каждого человека свой набор проектов; владелец платформы
(`owner` в `users.json`) видит и правит всё. `can_edit` в каждом проекте
списка — может ли этот человек править (клиент прячет кнопки). **Чужой проект
не существует**: `GET`/`PATCH`/`DELETE /api/projects/:id`, `?project=` в
списках, `projectId` при создании записи модуля и `?project=` у актов/ГГЭ
отвечают одинаково — `404 { error: "Проект не найден" }`, существование не
подтверждается. Мягко удалённый проект — тоже `404`; его записи (задания,
проверки, сравнения, комплекты, сессии) уходят из списков, но по прямой ссылке
и по токену сессии читаются, а любая правка в них (`PATCH`/`PUT`/`POST`/`DELETE`,
запуск прогона, новая версия) — `404 { error: "Проект не найден" }`, как и всё
остальное в удалённом проекте. Единственное исключение — «Ранние
работы» (`legacy`): они видны всем, а правка (`PATCH`, отметки, новая запись
с явным `projectId: "legacy"`) не владельцем — `403`. Пустой `projectId`
по-прежнему кладёт запись в «Ранние работы» без проверки (старый клиент).

**Записи модулей** (задание ТЗ, проверка, сравнение A→B, комплект
нормоконтроля и всё под ними — документ, прогоны, решения, экспорт) берутся
с проверкой проекта: запись чужого проекта — `404`; запись видимого проекта,
но не своя (`created_by` / `owner_user`) и не владельца платформы — читается,
а на `PATCH`/`PUT`/`POST`/`DELETE` отвечает
`403 { error: "Это чужая запись — править может автор или владелец платформы" }`.

## Посадка здания — сессии `/api/sessions`

Сессия — один прогон посадки: файлы, диалог, факты, план участка, варианты,
результаты. Данные живут до удаления или до TTL (`SESSION_TTL_HOURS`, 72 ч;
`0` — бессрочно).

Статусы задачи (`jobStatus`): `idle → queued → running → needs_clarification | completed | failed`.
`needs_clarification` — есть вопросы `pending`; после ответа на все обработка
продолжается сама. Повторный запуск при идущей задаче → `409`. Статусы вопросов:
`pending → answered`, также `needs_followup`, `closed`. Отдельно этап работы
(`stage`/`stageLabel`) — по нему интерфейс понимает, чего ждут от человека
(согласование зон, вариантов).

### Сессии и список

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| POST | `/api/sessions` | `{ deviceId?, projectId? }` → `201 { id, token }` — токен выдаётся один раз, в базе только хеш | U |
| GET | `/api/devices/:deviceId/sessions` | `?project=<id>` — сессии человека (плюс «ничьи» этого устройства) → `{ sessions: [{ id, title, jobStatus, createdAt, updatedAt, files }] }` — **без токенов**; тому, кто вправе править проект (его автор, владелец платформы), с `?project=` — все сессии проекта (список сходится со сводкой); без `?project=` сессии мягко удалённых проектов не показываются | U |
| POST | `/api/sessions/:id/token` | `{ deviceId? }` → `{ id, token }` — новый токен своей сессии (прежний отзывается); своя — заведённая этим человеком, «ничья» того же устройства, любая сессия проекта, который человек вправе править, или любая для владельца платформы; чужая → `403` | U |
| POST | `/api/sessions/:id/device` | привязать сессию к устройству и закрепить за вошедшим | S+U |
| GET | `/api/sessions/:id` | полное состояние (см. ниже) | S |
| GET | `/api/sessions/:id/status` | `{ jobStatus, events }` — для опроса; у события `ref` (ссылки на сущности `[{ type, id, label }]`) и `cause` (причина: замечание, правка, человек) — структурный журнал, 07.10.2026 | S |
| GET | `/api/sessions/:id/journal` | `?limit=` (до 1000) → `{ events, stats: { total, withRef, withCause } }` — журнал целиком со ссылками | S |
| GET | `/api/sessions/:id/messages` | `{ messages }` | S |
| DELETE | `/api/sessions/:id` | удалить сессию и все данные | S+U |
| POST | `/api/sessions/:id/settings` | `{ aiProvider?, aiModel?, kbChoice?, title? }` → `{ ok }`; недоступный провайдер → `400` | S+U |
| POST | `/api/sessions/:id/comment` | указание к исходным данным (уходит в каждый прогон) | S+U |
| POST | `/api/sessions/:id/cancel` | остановить текущую задачу | S+U |

`GET /api/sessions/:id` (сокращённо):
```json
{ "id": "…", "projectId": "legacy", "title": "…", "jobStatus": "needs_clarification",
  "settings": { "aiProvider": "", "aiModel": "", "kbChoice": "main" },
  "ai": { "provider": "lmstudio", "model": "qwen/qwen3.8-27b" },
  "usage": { "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "aiRequests": 0, "aiSubrequests": 0 },
  "stage": "idle", "stageLabel": "", "chatBusy": false, "pendingChats": 0,
  "workplan": { … }, "jobProgress": null, "suggestedRequirements": null,
  "files": [{ "id": "…", "name": "ГПЗУ.pdf", "size": 12345, "ext": "pdf" }],
  "messages": [{ "role": "assistant", "kind": "result", "content": "…" }],
  "questions": [{ "id": "…", "text": "…", "why": "…", "status": "pending", "answer": null, "options": [] }],
  "events": [{ "stage": "Зоны построены", "detail": "зон 8", "level": "info", "created_at": "…",
               "ref": [{ "type": "rule", "id": "rule-1", "label": "охранная зона 10 м" }, { "type": "buildable", "id": "plan", "label": "…" }],
               "cause": { "type": "human", "id": "note-…", "label": "замечание: …" } }],
  "results": [], "facts": [{ "key": "plot.area_m2", "value": "3700", "source": "ГПЗУ, стр. 1" }] }
```

### Файлы и порядок работы

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| POST | `/api/sessions/:id/files` | multipart, поле `files` (до 5 за запрос) → `{ uploaded, errors: [{ name, error }] }`; тип проверяется по magic bytes; запрос больше `UPLOAD_TOTAL_MB` → `413` | S+U |
| DELETE | `/api/sessions/:id/files/:fileId` | удалить файл | S+U |
| GET | `/api/sessions/:id/workplan.xlsx` | текущий порядок работы сессии (Excel) | S |
| POST | `/api/sessions/:id/workplan` | multipart `file` — свой порядок работы; не Excel → `400`, зип-бомба в xlsx → `422` | S+U |
| DELETE | `/api/sessions/:id/workplan` | вернуть стандартный порядок | S+U |

### Обработка и диалог

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| POST | `/api/sessions/:id/process` | запустить анализ; `{ instruction? }` дополняет методику → `202` | S+U |
| POST | `/api/sessions/:id/compare` | `{ models: [{ provider, model }, …] }` (2–4) — один анализ каждой моделью, итог `СРАВНЕНИЕ-МОДЕЛЕЙ.md` → `202` | S+U |
| POST | `/api/sessions/:id/messages` | `{ text }` — реплика помощнику; принимается всегда → `202 { ok, queued, pinnedAsComment }` | S+U |
| POST | `/api/sessions/:id/questions/:qid/answer` | `{ answer }` → `{ ok, continued, pending }`; когда `pending` не осталось — анализ продолжается сам | S+U |
| POST | `/api/sessions/:id/questions/:qid/skip` | пропустить вопрос — анализ пойдёт на допущении | S+U |

### План участка, зоны, варианты

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/api/sessions/:id/plan` | разбор чертежей: объекты, слои, участок (детерминирован, без модели) | S |
| POST | `/api/sessions/:id/plan/parcel-source` | границы ЗУ по поворотным точкам (ГПЗУ/ЕГРН); `points` — не меньше трёх пар конечных чисел `[x, y]`, `meta` — объект, иначе `400`; без `points` точки ищет модель в документах; полигон считает код | S+U |
| DELETE | `/api/sessions/:id/plan/parcel-source` | убрать заданные границы | S+U |
| POST | `/api/sessions/:id/plan/objects/:objectId` | правка типа/свойств объекта человеком (переживает переразбор) | S+U |
| DELETE | `/api/sessions/:id/plan/objects/:objectKey` | снять правку | S+U |
| GET | `/api/sessions/:id/plan/drawing` | чертёж: DWG (AutoCAD или LibreDWG) либо честно DXF — формат в заголовке `X-Drawing-Format` | S |
| GET | `/api/sessions/:id/plan/corrections.jsonl` | выгрузка правок «разбор → человек» для дообучения | S |
| POST | `/api/sessions/:id/annotations` | выделение области плана с комментарием | S+U |
| POST | `/api/sessions/:id/annotations/:aid` | правка выделения | S+U |
| DELETE | `/api/sessions/:id/annotations/:aid` | удалить выделение | S+U |
| POST | `/api/sessions/:id/annotations/:aid/ask` | вопрос модели по выделенной области (мультимодальный контекст) | S+U |
| POST | `/api/sessions/:id/plan/restrictions` | расчёт зон ограничений: модель даёт правила, движок строит полигоны | S+U |
| POST | `/api/sessions/:id/plan/variants` | сгенерировать четыре различающихся варианта посадки; `criterion` — `maxArea` (умолчание) или `bestAccess`; у каждого варианта `metrics.access` — подъезд пожарной техники (`ok`, `label`, `widthM`, `basis`, `entry`, `distanceM`, `reason`, `note`), считается геометрией | S+U |
| GET | `/api/sessions/:id/plan/variants` | варианты и решения по ним | S |
| POST | `/api/sessions/:id/plan/actions/:actionId` | решение по мероприятию с критическим объектом | S+U |
| POST | `/api/sessions/:id/plan/variants/:variantId/select` | выбрать вариант; `{ decisions: [{ actionId, decision: "allow" \| "forbid" }], decidedBy? }` | S+U |
| POST | `/api/sessions/:id/plan/export` | комплект по выбранному варианту: PDF, схема PNG, чертёж | S+U |
| GET | `/api/sessions/:id/critical-objects/unknown` | объекты чертежа, класс которых базе неизвестен | S |
| GET | `/api/sessions/:id/provenance/graph` | граф происхождения сессии (07.10.2026): `{ nodes: [{ id: "тип:ключ", type, kind, label, sub, props, orphan?, why? }], edges: [{ from, to, rel }], types, stats: { nodes, edges, coverage, missing, builtMs }, missing, planId, version }` — строится живым из тех же таблиц, что план; типы колонок — `public/provenance-core.js` | S |
| GET | `/api/sessions/:id/provenance/of/:nodeId` | цепочка «откуда это» для узла: `{ node, ancestors, descendants, edges, links, missing }`; `?down=` — глубина следствий (1); узел вьювера — `object:<id>`, зона — `zone:<id>`, выбранный вариант — `variant:selected`, территория — `buildable:plan`; нет узла → `404` | S |

### Этапы согласования

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| POST | `/api/sessions/:id/stages/zones/approve` | схема зон согласована → к вариантам | S+U |
| POST | `/api/sessions/:id/stages/zones/revise` | замечания к зонам — пересчёт с их учётом | S+U |
| POST | `/api/sessions/:id/stages/variants/revise` | замечания к вариантам — новая четвёрка | S+U |
| POST | `/api/sessions/:id/stages/variants/approve` | вариант согласован (с решениями по мероприятиям) | S+U |

### Результаты

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/api/sessions/:id/results` | `{ results: [{ id, filename, title, format, size }] }` | S |
| GET | `/api/sessions/:id/results/:resultId/download` | скачивание (`Content-Disposition: attachment`) | S |

Типовой набор: `ОТЧЁТ.md`, `session-data.json`, `генплан-эскиз.dxf`, `результаты.zip`.

### Объём здания — `/api/sessions/:id/volume`

Объёмная модель варианта посадки (2026-10-07). Нейросеть подсказывает
параметры, человек подтверждает, геометрию считает код, собирает Blender без
окна. Права — как у вариантов. Файлы модели лежат в
`data/outputs/<сессия>/volume/<модель>/` и отдаются только по белому списку имён.

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/sessions/:id/volume/status` | Доступен ли Blender (`blender.available`, `version`, `reason`), сколько моделей в сессии | S |
| POST | `/sessions/:id/volume/draft` | multipart: `variantId`, `brief`, `images[]` (до 4, PNG/JPEG/WebP по сигнатуре, до 6 МБ). Подсказки модели: `hints[] {field, value, label, source, confidence, note}`, `rejected[]`, `siteNotes[]`, `missingData[]`, `anomalies[]`, `route`. Картинки модели без зрения — `422` | S+U |
| POST | `/sessions/:id/volume/models` | `{variantId, spec}` — спецификация: `floors`, `floorHeightM`, `firstFloorHeightM`, `parapetM`, `core{enabled, position, widthM, lengthM}`, `facade{type: ribs\|curtain\|flat, ribSpacingM, ribDepthM, glassShare}`, `bands[{fromFloor, insetM}]`, `context{buildings, zones, roads, existingHeightM}`, `render{samples, width, height}`. Пустое — умолчание (названо в `assumptions`), противоречие — `422 {error, errors[]}`. Ответ `201 {model}` со статусом `queued` (Blender в очереди) или `no_blender` | S+U |
| GET | `/sessions/:id/volume/models` | Список моделей сессии | S |
| GET | `/sessions/:id/volume/models/:mid` | Модель: `spec`, `tep[]`, `checks[]` (сверка с предельной высотой: `ok\|exceeded\|needs_check\|none`, `basis`, `conflict`), `assumptions[]`, `warnings[]`, `status`, `statusLabel`, `engine`, `files{}`, `stats{}`, `note` | S |
| GET | `/sessions/:id/volume/models/:mid/files/:name` | Файл модели: `model.glb`, `model.obj`, `model.mtl`, `model.blend`, `iso.png`, `persp.png`, `scheme.svg`, `build.log`, `payload.json`; `?download=1` — вложением | S |
| DELETE | `/sessions/:id/volume/models/:mid` | Удалить модель и её файлы | S+U |

Статусы модели: `queued` → `building` → `done` / `failed` (причина в `note`);
`no_blender` — Blender не найден, есть только схема (`scheme.svg`), ТЭП и
сверка. После перезапуска сервера незавершённые сборки получают `failed`.
Собранные файлы дублируются в результаты сессии (`ОБЪЁМ-вариант-N.glb`,
`…-изометрия.png`, `….blend`), а комплект PDF получает раздел «Объёмная модель
варианта».

## Статистика — `/api/stats`

Своё видит каждый, чужое — владелец и допущенные (`owner`/`statsAll` в
`users.json`). Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/stats/overview` | расход по дням и провайдерам (`?days=`, `?user=` — только допущенным) |
| GET | `/api/stats/people` | расход по людям → `{ canSeeAll, people }` |
| GET | `/api/stats/balance` | деньги на счетах провайдеров → `{ providers }` |
| POST | `/api/stats/topups` | `{ provider, amountUsd, note?, happenedAt? }` — записать пополнение |
| DELETE | `/api/stats/topups/:id` | удалить запись о пополнении |

## Анализ ТЗ — `/api/tz`

Проверка задания на проектирование по чек-листу. Проект модуля хранит текст
документа и прогоны (таблицы `tz_*` в основной SQLite, вне TTL сессий).
Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/tz/meta` | `{ checklists, severities, itemStatuses }` |
| POST | `/api/tz/projects` | `{ name, checklist?, provider?, model?, object?, projectId? }` → `201 { project }` (без `document_text` и `object_json`, как в GET); `name`, `provider`, `model`, `projectId` — строки, `object` — объект до 20 000 символов, иначе `400` (то же на `PATCH`) |
| GET | `/api/tz/projects` | `?project=` → `{ projects: [{ id, name, checklist, ai_provider, ai_model, document_name, project_id, has_document, document_chars, run_count, last_run_status, last_run_id, … }] }`; без `?project=` — только задания видимых, не удалённых проектов |
| GET | `/api/tz/projects/:id` | `{ project, runs }` (без текста документа) |
| PATCH | `/api/tz/projects/:id` | имя, чек-лист, модель, объект; `checklist` — строка из перечня, иначе `400` |
| DELETE | `/api/tz/projects/:id` | удалить |
| GET | `/api/tz/projects/:id/document` | `{ name, note, text }` |
| PUT | `/api/tz/projects/:id/document` | `{ text, name? }` — вставить текст руками; нестрока → `400` |
| POST | `/api/tz/projects/:id/document/file` | multipart `file`: DOCX, PDF с текстовым слоем, TXT, MD; скан → `422`; больше `UPLOAD_TOTAL_MB` → `413` |
| POST | `/api/tz/projects/:id/analyze` | запустить прогон → `202 { runId, status: "queued" }`; идущий прогон → `409` |
| GET | `/api/tz/runs/:rid` | `{ run }` — статус, прогресс, находки; у находки модели `quote_check`/`quote_note` (сверка цитаты кодом) и, после возврата автору, `quote_retry` (`confirmed` / `withdrawn` / `kept` / `unconfirmed` / `unanswered`), `quote_retry_rounds`, `quote_retry_note`; сводка возврата — `result.quote_retry` и строка в `result.unverified` |
| POST | `/api/tz/runs/:rid/findings/:fid/decision` | решение человека по находке |
| GET | `/api/tz/runs/:rid/export.xlsx` | реестр замечаний (Excel); незавершённый прогон → `409` |
| GET | `/api/tz/runs/:rid/export.docx` | отчёт (Word) |

## Проверка документа — `/api/doccheck`

Проверка документа с автоподбором промпта из библиотеки (`библиотека-промптов/`)
плюс сравнение двух редакций «A → B». Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/doccheck/meta` | `{ types }` — типы документов библиотеки |
| POST | `/api/doccheck/checks` | `{ name, provider?, model?, projectId? }` → `201 { check }`; нестроки в полях → `400` (то же на `PATCH` и у сравнений A→B) |
| GET | `/api/doccheck/checks` | `?project=` → `{ checks: [{ id, name, ai_provider, ai_model, document_name, project_id, has_document, document_chars, detected_type, chosen_type, run_count, last_run_status, last_run_id, … }] }`; без `?project=` — только из видимых, не удалённых проектов |
| GET | `/api/doccheck/checks/:id` | проверка с прогонами (без текста) |
| PATCH | `/api/doccheck/checks/:id` | имя, модель, выбранный тип документа (`chosen_type`) и промпт (`chosen_prompt_id`); `chosen_type: ""` снимает и промпт, `chosen_prompt_id: null` — только промпт |
| DELETE | `/api/doccheck/checks/:id` | удалить |
| PUT | `/api/doccheck/checks/:id/document` | `{ text, name? }` — текст руками → `{ document: { name, chars }, runId }`: загрузка САМА запускает прогон, `runId` — его id (`null`, если прогон уже идёт); нестрока → `400` |
| POST | `/api/doccheck/checks/:id/document/file` | multipart `file`: DOCX, PDF с текстовым слоем, TXT, MD, XML (график MS Project) → `201 { document, runId }` (автозапуск, как у PUT); больше `UPLOAD_TOTAL_MB` → `413` |
| POST | `/api/doccheck/checks/:id/analyze` | прогон → `202 { runId, status: "queued" }` |
| GET | `/api/doccheck/runs/:rid` | `{ run }` — у находок те же поля сверки цитаты и возврата автору, что в «Анализе ТЗ» (`quote_check`, `quote_note`, `quote_retry*`); сводка — `result.quote_retry` |
| POST | `/api/doccheck/runs/:rid/findings/:fid/decision` | решение по находке |
| GET | `/api/doccheck/runs/:rid/export.xlsx` | реестр находок (Excel) |
| POST | `/api/doccheck/ab` | `{ name, provider?, model?, projectId? }` — сравнение редакций → `201 { ab }` |
| GET | `/api/doccheck/ab` | `?project=` → `{ list }` |
| GET | `/api/doccheck/ab/:id` | `{ ab }` |
| PATCH | `/api/doccheck/ab/:id` | имя, модель |
| DELETE | `/api/doccheck/ab/:id` | удалить |
| PUT | `/api/doccheck/ab/:id/docs/:kind` | текст руками; `kind` — `req` (требования проекта/ТЗ), `a` (проектная модель), `b` (предлагаемая); документы одного `kind` дописываются друг к другу |
| POST | `/api/doccheck/ab/:id/docs/:kind/file` | файл того же `kind` (те же форматы); больше `UPLOAD_TOTAL_MB` → `413` |
| DELETE | `/api/doccheck/ab/:id/docs/:kind` | убрать документы этого `kind` |
| POST | `/api/doccheck/ab/:id/run` | запустить сравнение → `202 { status: "running" }` |
| POST | `/api/doccheck/ab/:id/rows/:rowId/decision` | решение по строке сравнения |
| GET | `/api/doccheck/ab/:id/export.xlsx` | таблица сравнения (Excel) |

## Нормоконтроль — `/api/normo`

Своя БД PostgreSQL + pgvector (`NORMO_DATABASE_URL`, порт 5433), файлы — в
`NORMO_DATA_DIR`, база знаний модуля — каталог `нормоконтроль/` (`NORMO_KB_DIR`).
Схема разворачивается при первом запросе к модулю. Все маршруты — **U**.
Даты (`date_started`, `checked_at`) — строкой `YYYY-MM-DD`. Гейт «свои проекты»
стоит на каждом числовом id: объект чужого проекта платформы — `404`, правка
комплекта в «Ранних работах» — владельцу платформы или автору комплекта
(`owner_user`), иначе `403`; любая запись в мягко удалённый комплект
(`archived_at`) — `404 { error: "Комплект не найден" }`, чтение по прямой
ссылке остаётся. NUL-байт из строк тела вырезается; `name` и `customer`
комплекта режутся до 200 символов. Фильтры списков (`status`, `severity`,
`scope`) принимают только значения из перечня, иначе `400`.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/normo/health` | `{ db, rules: { files, count, hash } }` |
| GET | `/api/normo/catalog/rules` | каталог правил; фильтры `?applies_to=`, `?severity=` |
| POST | `/api/normo/projects` | `{ name, stage, dateStarted, customer?, objectKind?, localOnly?, platformProjectId? }` → `201 { project }`; два одинаковых POST дают два комплекта (ключа идемпотентности нет) |
| GET | `/api/normo/projects` | `?project=<проект платформы>` → `{ projects }` |
| GET | `/api/normo/projects/:id` | `{ project }` |
| DELETE | `/api/normo/projects/:id` | мягкое удаление комплекта (`archived_at`): из списков и сводки уходит, версии и замечания читаются по прямой ссылке → `{ ok: true }`; повторно → 404; чужой → 404, «Ранние работы» не автором → 403 |
| PUT | `/api/normo/projects/:id/sections` | состав разделов `{ sections: [{ code, name, … }] }`; `code` до 64 символов и без повторов, иначе `400`; `name` режется до 300 |
| POST | `/api/normo/projects/:id/sections/:code/versions` | multipart `files[]`, `stage` (П/Р), `author?`, `note?` → `201 { version, files, section, check }`; загрузка сама запускает проверку: `check` = `{ runId, status, cached }` либо `{ error }`, если прогон не стартовал (версия при этом создана). Тот же файл новой версией → `cached: true` и свой прогон с копией замечаний; пустой файл, исполняемый или подделка под PDF/DOCX → `422`; параллельные загрузки в один раздел выстраиваются в очередь (номера версий подряд) |
| GET | `/api/normo/sections/:sid/versions` | `{ versions }` |
| GET | `/api/normo/versions/:vid` | `{ version }` |
| POST | `/api/normo/versions/:vid/check` | проверка версии, `{ force? }` → `{ runId, status: "running" \| "done" \| "failed", cached }`; `cached: true` — готовый прогон этой версии либо копия прогона той же по содержимому версии этого раздела (проверки заново не выполняются); `force: true` запускает заново; упавший (`failed`) прогон кэшем не считается — следующий запрос запускает проверку заново. Повторный прогон той же версии её замечания не дублирует: совпавшее по правилу и месту остаётся одной строкой (со статусом и решением человека) и переходит к новому прогону, не найденное вновь при выполненном правиле закрывается как `fixed`. Смысловые проверки включает `NORMO_LLM` |
| GET | `/api/normo/runs/:rid` | `{ run }` — журнал по правилам и замечания; итог верификатора и возврата находки автору — хвостом `wording` в квадратных скобках, сводка возврата — `run.params.llm_retry` |
| GET | `/api/normo/versions/:vid/findings` | `{ findings }` |
| PATCH | `/api/normo/findings/:fid` | `{ status: open \| fixed \| rejected \| accepted_with_deviation, verification: human_confirmed \| human_rejected }` |
| POST | `/api/normo/projects/:id/input-data` | multipart `files[]` + `kind` — исходные данные (ТЗ, ГПЗУ, ТУ) → извлечение требований; правила файлов те же, что у версий (`422`) |
| GET | `/api/normo/projects/:id/input-data` | `{ inputData }` |
| GET | `/api/normo/projects/:id/requirements` | требования из исходных данных |
| GET | `/api/normo/projects/:id/traceability` | прослеживаемость «требование → раздел» |
| GET | `/api/normo/projects/:id/uncovered` | требования без покрытия разделами |
| POST | `/api/normo/projects/:id/check-complex` | комплексная (межразделная) проверка → `{ runId, status, cached }` |
| GET | `/api/normo/projects/:id/findings` | находки по проекту |
| GET | `/api/normo/sections/:sid/diff` | сравнение версий раздела → `{ diff }` |
| GET | `/api/normo/diffs/:did` | `{ diff }` |
| GET | `/api/normo/diffs/:did/impact` | на какие разделы влияет изменение |
| PATCH | `/api/normo/impact/:iid` | решение по влиянию → `{ link }` |
| POST | `/api/normo/versions/:vid/reports` | `{ verdictCompliant?, verdictApproved? }` → заключение нормоконтроля (DOCX по шаблону) → `201 { report }`; вердикты — только от человека и только `true`/`false`/`null` (иначе `400`), подпись `reviewer` — ФИО вошедшего (значение из тела игнорируется); версия без завершённого прогона даёт заключение с пустыми галочками («не проверялось»); повтор с теми же данными формы не создаёт новую строку — `200 { report, reused: true }` |
| GET | `/api/normo/reports/:rid` | `{ report }` |
| GET | `/api/normo/reports/:rid/file` | файл заключения (`?format=json` — данные формы) |

## Входной контроль ГГЭ — `/api/gge`

Реквизитно-форматная проверка комплекта перед подачей. Детерминированно,
без моделей, ничего не хранится. Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| POST | `/api/gge/forks` | `{ taskDate, fgisDate }` — развилки по датам, чистый расчёт |
| POST | `/api/gge/check` | multipart `files[]` + `fields` (JSON «реквизит → эталон») + даты → отчёт проверки; `?project=<id>` ставит отметку в проекте — только тому, кто вправе его править (чужой → `404`, «Ранние работы» не владельцем → `403`, проверяется до разбора файлов) |

## Акты (АОСР) — `/api/akty`

Черновики актов из реестра и шаблона, сверка дат акт↔журнал. Без моделей и
без хранения. Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| POST | `/api/akty/registry/preview` | multipart `registry` (XLSX) → `{ headers, rowCount, sample }` |
| POST | `/api/akty/template/preview` | multipart `template` (DOCX) → `{ keys }` — плейсхолдеры шаблона |
| POST | `/api/akty/generate` | `registry` + `template` → ZIP черновиков; отчёт о пропусках в заголовке `X-Akty-Report`; `?project=<id>` ставит отметку (правило то же, что у ГГЭ); не zip под именем DOCX → `422` «Файл не читается как DOCX» |
| POST | `/api/akty/dates` | `acts` + `journal` (XLSX) → таблица конфликтов дат; `?project=<id>` — отметка по тому же правилу |

## Вопрос по нормам — `/api/ntd`

Седьмой модуль проекта (07.10.2026): вопрос к базе знаний, ответ со ссылками на
документ и пункт. Код находит выдержки (`kb.search`, по отметке — корпус
нормоконтроля), модель отвечает только по ним, каждую ссылку код сверяет с
выдержкой (`services/ntd-cite.js`). Ответ готовится в фоне. Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/ntd/meta` | `{ bases: [{ id, label }], kb, corpus: { available, reason, docs: [{ code, chunks }] }, maxQuestion }` — базы знаний, состояние индекса, доступен ли корпус нормоконтроля |
| GET | `/api/ntd/questions` | `?project=` → `{ questions: [{ id, projectId, question, kb, corpus, status, progress, error, provider, model, createdBy, createdByName, createdAt, finishedAt, found, counts }] }`; без `?project=` — вопросы видимых проектов; чужой проект → `404` |
| POST | `/api/ntd/questions` | `{ projectId, question, kb?: "main" \| "verified", corpus?: boolean }` → `202 { question }` (статус `queued`); пустой вопрос или длиннее 2000 знаков → `422`; нестрока, чужая база, `corpus` не булев → `400`; у проекта не выбрана нейросеть → `422`; база знаний не подключена → `503`. Нейросеть — проектная, тело запроса её не задаёт |
| GET | `/api/ntd/questions/:id` | `{ question }` + `result` (`answer`, `found`, `citations[]` — `n, doc, clause, quote, claim, excerpt, status: confirmed \| partial \| registry \| unknown, label, note`; `counts`, `missing`, `anomalies`, `uncited` (шифры в тексте без ссылки), `dangling` (`[n]` без записи), `notes`, `search { kb, kbLabel, mode: vector \| keyword \| none, kbCount, corpus: off \| ok \| unavailable, corpusCount, corpusNote }`, `modelCalled`) и `excerpts[]` — что видела модель. Без выдержек модель не вызывается (`modelCalled: false`) |
| DELETE | `/api/ntd/questions/:id` | мягкое удаление — автор вопроса или владелец проекта; чужой → `404`/`403` |

## Обсуждение фрагмента — `/api/fragment-chat`

Разговор о выделенном на любой странице тексте (замечание владельца 10.09.2026).
С 07.10.2026 модели уходят выдержки базы знаний (`main`, блок `<knowledge_base>`),
а у реплики модели есть `sources`. Все маршруты — **U**.

| Метод | Путь | Смысл |
|---|---|---|
| POST | `/api/fragment-chat/threads` | `{ projectId?, module?, entityId?, anchor?, fragment, context? }` → `{ thread }`; то же выделение в том же месте возвращает прежнюю нить; пустой фрагмент → `422`, чужой модуль → `400` |
| GET | `/api/fragment-chat/threads` | `?project=&module=&entity=` → `{ threads }` — только свои нити |
| GET | `/api/fragment-chat/threads/:id` | `{ thread }` с `messages[]`; у реплик модели `sources: { mode, excerpts: [{ n, doc, clause }], refs: [{ code, status: excerpt \| registry \| unknown, label }] }` |
| POST | `/api/fragment-chat/threads/:id/messages` | `{ message }` → `{ reply, provider, model, truncated, sources }`; нейросеть — проектная, нет выбора → `422` |

## Датасет — `/api/dataset`

Сбор обучающих пар для дообучения локальных моделей. Доступ: **U** плюс
`datasetAccess` (`DATASET_OPEN=1` — всем вошедшим; `0` — владельцу и людям с
`"dataset": true`). Статусы пар с клиента не принимаются; удаление мягкое.

| Метод | Путь | Смысл |
|---|---|---|
| GET | `/api/dataset/settings` | `{ settings, datasetOpen }` |
| PUT | `/api/dataset/settings` | настройки модуля (модель генерации и др.) |
| GET | `/api/dataset/documents` | `{ documents }` |
| POST | `/api/dataset/documents` | multipart `file` → `201 { document, duplicate }` (повтор по хэшу — `200 { duplicate: true }`) |
| GET | `/api/dataset/documents/:docId` | `{ document, progress }` |
| GET | `/api/dataset/documents/:docId/file` | исходный файл |
| POST | `/api/dataset/documents/:docId/generate` | перезапуск генерации черновиков |
| GET | `/api/dataset/documents/:docId/elements` | `?state=` → `{ elements, progress }` |
| GET | `/api/dataset/elements/:elementId` | `{ element, pairs }` |
| POST | `/api/dataset/documents/:docId/elements/:elementId/defer` | «пропустить» элемент |
| POST | `/api/dataset/elements/:elementId/pairs` | ручная пара (всегда `pending`) → `201 { pair }` |
| PATCH | `/api/dataset/pairs/:pairId` | правка `question`/`answer` (optimistic lock: конфликт → `409 { updatedBy, updatedAt }`) |
| POST | `/api/dataset/pairs/:pairId/validate` | подтвердить (ФИО — из токена) |
| POST | `/api/dataset/pairs/:pairId/reject` | отклонить |
| DELETE | `/api/dataset/pairs/:pairId` | мягкое удаление |
| POST | `/api/dataset/pairs/:pairId/restore` | вернуть |
| GET | `/api/dataset/pairs` | история: `?q=&status=&document=&validator=&kind=&origin=&from=&to=&sort=` |
| GET | `/api/dataset/export` | весь валидированный набор (JSONL), фильтры UI не учитываются |

## Разбор PDF по форматам — `/api/print`

Отдельная вкладка вне проектов (`/print.html`). Детерминированно, моделей нет:
poppler читает боксы и `/Rotate` каждой страницы, код классифицирует лист по
ГОСТ 2.301-68 (основной → кратный → плюсовой → НС) и назначает носитель по
короткой стороне (лист принтера или рулон плоттера). На каждую корзину
собирается один PDF-пакет, который оператор открывает во вкладке и печатает.
Все запросы, кроме билета, — с `X-User-Token`. Разбор у человека один: новый
стирает предыдущий; срок хранения — `PRINT_TTL_HOURS` (24 ч).

| Метод | Путь | Что делает |
|---|---|---|
| GET | `/park` | парк носителей и таблицы форматов (`park.json`), настройки по умолчанию, лимиты (`chunkBytes`, `maxFileBytes`, `maxTotalBytes`, `maxFiles`, `ttlHours`, `ticketMinutes`), `poppler: true/false` |
| GET | `/jobs` | текущий разбор человека (`job` или `null`) |
| POST | `/jobs` | новый разбор (прежние удаляются) → 201 `{ job }` |
| GET | `/jobs/:id` | состояние: `status` (new · running · done · error · cancelled · interrupted), `progress {phase, done, total, label}`, `files`, `summary`, `packages`, `problems`; `?records=1` у готового разбора добавляет `records` — строку на каждый лист |
| DELETE | `/jobs/:id` | удалить разбор со всеми файлами |
| POST | `/jobs/:id/files` | JSON `{ name, size }` → 201 `{ file: { id, chunks, chunkSize, … } }`; только `.pdf`, потолки по лимитам |
| PUT | `/jobs/:id/files/:fid/chunks/:n` | тело `application/octet-stream` — кусок `n` ровно `chunkSize` байт (последний — остаток); пишется по смещению, повтор и перестановка безвредны; `complete: true` у файла, когда собраны все |
| DELETE | `/jobs/:id/files/:fid` | убрать файл; прежний результат сбрасывается |
| POST | `/jobs/:id/run` | JSON настроек: `tolerance` (мм, 0…20, по умолчанию 3), `box` (crop · media · trim · art), `scanOnly`, `multiplesOwn`, `plusOwn`, `plusRolls` → 202; 409, если не все файлы дособраны или разбор уже идёт |
| POST | `/jobs/:id/cancel` | остановить: исходники остаются, пакеты не собираются |
| GET | `/jobs/:id/report.csv` | отчёт: `;`, UTF-8 с BOM, строка на лист (файл, страница, габариты, Rotate, бокс, класс, формат, корзина, носитель, рулон, отрез, пакет и страница в нём, имя листа по ТЗ, примечание) |
| GET | `/jobs/:id/report.json` | то же плюс настройки, сводка, пакеты и проблемы |
| POST | `/jobs/:id/tickets` | билет на `PRINT_TICKET_MINUTES`: `{ ticket, expiresAt, packages: [{ bucket, file, pages, bytes, url }] }` |
| GET | `/p/:ticket/:file` | пакет во вкладку **без** `X-User-Token`: `application/pdf`, `Content-Disposition: inline`, Range поддерживается; чужой, устаревший билет или имя не из списка пакетов — 404 |

Корзины: `А5`…`А0` (стандарт), `А4+`…`А0+` (плюсовые, по флагу — в `НС`),
`НС А4` / `НС А3` (лист принтера или рулон 297), `НС А2` (рулон 420), `НС А1`
(594), `НС А0` (841), `НС 96` (960), при `plusRolls` — `НС А3+` и т. д.;
`_ТРЕБУЕТ_РЕШЕНИЯ` — короткая сторона шире всех рулонов. Кратные форматы
ГОСТ по умолчанию идут в корзину своего рулона, `multiplesOwn` выносит их в
собственные пакеты (`А4х3`, …).

## Офис — `<OFFICE_PATH>/api` (по умолчанию `/office/api`)

Скрытая страница без входа (решение владельца 08.10.2026): каждый ответ несёт
`X-Robots-Tag: noindex, nofollow, noarchive`, `GET /robots.txt` закрывает путь.
Ответы чата — поток событий `text/event-stream` (`event: <имя>` + `data: <JSON>`).
Канал машин (ingest) принимает только запросы с сервисным ключом `X-Office-Key`
(`OFFICE_INGEST_KEY`); без ключа на сервере — 503. При заданном `OFFICE_ACCESS_KEY`
всё остальное API требует заголовок `X-Office-Access` с этим ключом, иначе
`401 { "error": "Нужен ключ доступа к офису", "needKey": true }` — страница
спрашивает ключ один раз и хранит его в браузере. Без ключа доступа запуск
агентов идёт в режиме «только чтение» (`OFFICE_RUN_PERMISSIONS=read`).

| Метод | Путь | Смысл | Заголовок |
|---|---|---|---|
| GET | `/` | страница офиса | — |
| GET | `/api/floors` | этажи с агентами и состояниями, лента последних 20 запусков, лимиты | — |
| GET | `/api/agents/:id` | карточка: описание, навыки, инструменты, MCP, промт, модель, источник, история мозгов; `run` — можно ли запустить и почему нет | — |
| PATCH | `/api/agents/:id` | `{floor, notes, purpose, model}` — ручные поля; `model: ''` — сброс к источнику; 422 — этажа или модели нет в списке | — |
| DELETE | `/api/agents/:id` | убрать из офиса (скрыть; журнал сохраняется); `POST …/restore` — вернуть | — |
| POST | `/api/agents/:id/write-model` | записать действующую модель в frontmatter файла агента; на другой машине — отложенная запись для её сканера | — |
| POST | `/api/agents/:id/ask` | режим «Справка»: `{message, history?}` → события `start`, `text {delta}`, `done {text, provider, model}`, `error {error, status}` | — |
| POST | `/api/agents/:id/run` | режим «Запуск»: `{message, sessionId?}` → `run`, `init {sessionId, model}`, `text`, `tool`, `tool_result`, `permission`, `log`, `done {status, result, run}`; 409 — раннер недоступен, 429 — лимит | — |
| GET | `/api/runs/:id/events` | переподключение к потоку запуска (буфер событий, затем живые) | — |
| POST | `/api/runs/:id/stop` | прервать запуск (статус «прервано») | — |
| GET | `/api/runs` | журнал: `?agent=&status=&origin=&from=&to=&limit=&offset=` | — |
| POST | `/api/director` | `{message, history?}` → `done {answer, agents:[{id,name,floor,why}], needNew, newAgentBrief, unknown}` | — |
| GET | `/api/models` | список мозгов из конфигурации офиса | — |
| GET | `/api/limits`, `/api/search?q=`, `/api/status` | лимиты и расход, поиск по имени и навыку, состояние сканеров и раннера | — |
| POST | `/api/ingest/agents` | снимок машины `{machine, agents[], roots?}`; ответ — счётчики и отложенные записи модели | `X-Office-Key` |
| POST | `/api/ingest/runs` | запись журнала от хука или платформы (одна или `{runs: []}` до 200); `externalId` защищает от повторов | `X-Office-Key` |
| GET/POST | `/api/ingest/pending`, `/api/ingest/pending/:id` | отложенные записи модели для машины и подтверждение | `X-Office-Key` |

## Коды ошибок

| Код | Когда |
|---|---|
| 400 | невалидные данные: пустое поле, битый id, нестрока в текстовом поле, неизвестный провайдер или база, неподдерживаемый файл, битое percent-кодирование в пути |
| 401 | нет токена человека (`needLogin: true`) |
| 403 | заявка не одобрена (`status: "pending"`), чужая сессия, закрытый модуль; правка чужой записи в видимом проекте («Ранние работы» не владельцем, чужое задание/комплект) |
| 404 | сессия/проект/файл не найдены либо неверный токен сессии (ответ единый — сессии не перечисляются); чужой или удалённый проект платформы и всё в нём — существование не подтверждается |
| 409 | прогон уже идёт; экспорт незавершённого прогона; конфликт правки пары |
| 413 | файл или тело больше лимита (`UPLOAD_TOTAL_MB` на запрос с файлами — везде, где принимаются файлы) |
| 422 | файл принят, но текста в нём нет (скан без слоя), он не разобран или запись zip внутри docx/xlsx больше `ZIP_ENTRY_MB` |
| 429 | лимит запросов на IP или превышен лимит одновременных задач |
| 500 | внутренняя ошибка (детали — только в серверных логах) |

## Защита

- Лимиты на IP: общий (`RATE_LIMIT_GENERAL`), для дорогих операций
  (`RATE_LIMIT_EXPENSIVE`: создание сессии, загрузка, запуск модели) и для
  входа (`RATE_LIMIT_AUTH`). Отдельный потолок на адрес TCP-соединения
  (`RATE_LIMIT_PEER_FACTOR`) не обходится подделкой `X-Forwarded-For`.
- `trust proxy` — `loopback` по умолчанию (`TRUST_PROXY`): сервер слушает
  127.0.0.1 за cloudflared, других хопов нет.
- Path traversal исключён: имена файлов санитизируются, выдача проверяет, что
  путь остаётся внутри каталога сессии.
- Типы файлов проверяются по содержимому (magic bytes), не только по расширению;
  загруженные файлы не отдаются как статика и не исполняются.
- Ключи провайдеров живут только на сервере; облако выдаётся по флагам в
  `users.json` и домену запроса (`services/ai/cloud-access.js`).
- Серверные ошибки логируются с полным stack trace, клиент получает нейтральное сообщение.
