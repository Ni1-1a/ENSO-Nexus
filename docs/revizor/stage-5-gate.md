# Этап 5. Блокировка публикации

<!-- паспорт документа -->

| Поле | Значение |
|---|---|
| Тип | Отчёт |
| Статус | выполнено |
| Дата | 07.10.2026 |
| Владелец | Никита (владелец платформы) |
| Относится к | enso-platform |

## Кратко

Дата: 07.10.2026. Исполнитель: Claude Code. Основание: ТЗ, разделы 8 и 9, этап 5; решение владельца — bare-репозиторий на сервере с хуками приёма вместо `git archive`.

## Что создано

| Файл | Что это |
|---|---|
| `.claude/hooks/gate-check.sh`, `.claude/settings.json` | Хук Claude Code: `PreToolUse` на `Bash` перехватывает `git push` на серверный remote (имя из `git config revizor.serverremote`, по умолчанию `vps`, или URL с `/opt/enso.git`), находит пушимый коммит, считает хеш дерева и читает отчёт из коммита; без зелёного `release-gate` — отказ с кодом 2 и причиной. Пуш на GitHub не трогается |
| `scripts/git-hooks/pre-push` | То же для людей из терминала: по каждой пушимой ссылке — отчёт и вердикт (RL-1), сообщения новых коммитов с 07.10.2026 16:45 (CD-9). Обходится `--no-verify`, сервер — нет |
| `scripts/git-hooks/commit-msg` | Держит формат `тип(область): описание` при коммите; Merge/Revert/fixup пропускает |
| `scripts/revizor/install-hooks.js` + `prepare` в `package.json` | `npm install` подключает хуки через `core.hooksPath = scripts/git-hooks` у каждого, кто клонировал; без `.git` молча выходит |
| `scripts/revizor/tree-hash.sh`, `verdict-of.sh` | Хеш дерева без `.revizor/reports/` на sh (совпадает с `tree-hash.js`, проверено на двух коммитах) и чтение вердикта из коммита — работают и в bare-репозитории |
| `scripts/git-hooks/server/pre-receive` | Хук приёма: любая ветка принимается только с зелёным отчётом в коммите и подписанными коммитами; модель и ключи не нужны; не обходится |
| `scripts/git-hooks/server/post-receive` | Выкладка только `main`: `checkout -f` в `/opt/enso`, `npm install --omit=dev`, `sudo systemctl restart enso`, журнал `/opt/enso/logs/deploy.log`; `data/`, `.env`, `node_modules/`, `logs/`, `users.json`, `backups/`, `.ssh/` не трогаются |
| `scripts/git-hooks/server/install-server.sh` | Идемпотентная установка на VPS от root: `/opt/enso.git` (владелец `enso`), хуки, ключ ssh для `enso`, sudo без пароля только на restart/status службы |
| `DEPLOYMENT.md` | Раздел «Вариант В (с 07.10.2026): пуш на сервер с проверкой ревизора» в начале файла |
| `scripts/revizor/checks.js` | Проверка коммитов считает с 07.10.2026 16:45 — с момента ввода хуков, после последнего коммита параллельной сессии |

## Показано на тестовой ветке

Серверные хуки прогнаны на локальном bare-репозитории с теми же файлами `pre-receive`, `tree-hash.sh`, `verdict-of.sh` (временный remote, затем убран). Ветка `revizor-test` от `56b4644`:

| Шаг | Что сделано | Итог |
|---|---|---|
| 1 | `git push <сервер> HEAD:refs/heads/revizor-test` без отчёта | `pre-push` на маке: «нет отчёта .revizor/reports/1d2b47c0….json — запустите /release-gate» (RL-1), пуш не ушёл |
| 2 | То же с `--no-verify` | `pre-receive`: «публикация без зелёного вердикта запрещена», `[remote rejected]` |
| 3 | Коммит с зелёным отчётом `release-gate` для этого дерева | `pre-push` ✔, сервер ✔, ветка принята (не `main` — без выкладки) |
| 4 | Пустой коммит «правки» в обход `commit-msg` | сервер: «коммит 1e45f05: «правки» — нужен формат тип(область): описание (CD-9)», `[remote rejected]` |
| 5 | `gate-check.sh` на команде `git push <сервер> revizor-test` | выход 0 при зелёном отчёте; на `main` без отчёта — выход 2 с причиной |

Хеш дерева не меняется от добавления отчёта в `.revizor/reports/` и меняется от любого изменения кода — проверено на `HEAD` и `HEAD~1`.

## Что не сделано и почему

**Установка на VPS не выполнена.** Команда `install-server.sh` на сервере — создание `/opt/enso.git`, ключ ssh для пользователя `enso` и правило sudo — была остановлена классификатором автоматического режима Claude Code как опасное действие. Я не обходил запрет. Файлы для установки готовы; remote `vps` в репозитории по-прежнему указывает на удалённый сервер `195.24.71.136`.

Что сделать владельцу (две минуты, от root на VPS):

```bash
scp -i ~/.ssh/enso-vps scripts/git-hooks/server/pre-receive scripts/git-hooks/server/post-receive scripts/git-hooks/server/install-server.sh scripts/revizor/tree-hash.sh scripts/revizor/verdict-of.sh ~/.ssh/enso-vps.pub root@80.78.248.62:/tmp/
```

```bash
ssh -i ~/.ssh/enso-vps root@80.78.248.62 'cd /tmp && sh install-server.sh /tmp/enso-vps.pub'
```

```bash
git remote set-url vps enso@80.78.248.62:/opt/enso.git
```

После этого проверка на тестовой ветке повторяется теми же шагами 1–4 уже против VPS. Либо разрешить этот шаг Claude Code правилом permissions для Bash — тогда я выполню его сам.

**`main` на сервер не пушился.** Для `main` отчёта с зелёным вердиктом нет, и по правилу RL-1 он не пройдёт; первая выкладка через пуш состоится после `/release-gate` на этапе 6. До тех пор `/opt/enso` остаётся в состоянии выкладки 07.10.2026 16:35 (`git archive` параллельной сессии). `git archive` кладёт код мимо проверки — его стоит остановить.

## Примечания

- Хуки Claude Code из `.claude/settings.json` действуют после подтверждения доверия к папке и в новых сессиях.
- У серверного `post-receive` деплой идёт от пользователя `enso`; перезапуск службы — через `sudo`, ограниченный двумя командами.
- Формат коммитов проверяется с 07.10.2026 16:45: шесть коммитов параллельной сессии за сегодня под правило не попадают.
