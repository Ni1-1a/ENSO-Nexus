#!/usr/bin/env bash
# Перенос данных с мака на сервер. Запускать НА МАКЕ.
#
# Имена переменных латиницей: zsh кириллические имена принимает, bash — нет,
# и скрипт, отлаженный в одном, молча ломается в другом (проверено на
# установочном скрипте: `ДОМЕН=... bash …` bash прочитал как имя команды).
#
#   bash deploy/перенос-данных.sh 195.24.71.136
#
# Переносится то, чего нет и не будет в git: ключи, список людей, база.
set -euo pipefail
SERVER="${1:?Укажите адрес сервера}"
KEY="${KEY:-$HOME/.ssh/enso-vps}"
LOCAL="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE="/opt/enso"

ssh_do() { ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "root@$SERVER" "$@"; }

# На маке rsync — это openrsync (не GNU): ключей вроде --info=progress2 у него
# нет, и он падает с «unrecognized option», а не игнорирует их.
echo "▸ Останавливаю сервер на маке — базу нельзя копировать на ходу"
# SQLite в режиме WAL держит последние записи в app.db-wal. Скопировать один
# app.db у работающего сервера — значит приехать без хвоста последних сессий.
bash "$LOCAL/scripts/serve-public.sh" stop || true
sleep 2

echo "▸ Свожу WAL в основной файл"
sqlite3 "$LOCAL/data/app.db" "PRAGMA wal_checkpoint(TRUNCATE);" > /dev/null

echo "▸ Останавливаю службу на сервере (если уже работала)"
ssh_do 'systemctl stop enso 2>/dev/null || true'

echo "▸ Ключи и список людей"
scp -i "$KEY" "$LOCAL/.env" "root@$SERVER:$REMOTE/.env"
scp -i "$KEY" "$LOCAL/users.json" "root@$SERVER:$REMOTE/users.json"

echo "▸ База и файлы проектов (около 290 МБ)"
rsync -a -e "ssh -i $KEY" \
  --exclude '.DS_Store' \
  "$LOCAL/data/" "root@$SERVER:$REMOTE/data/"

echo "▸ База знаний: только то, что нужно для переиндексации (44 МБ из 892)"
rsync -a -e "ssh -i $KEY" \
  --exclude '.DS_Store' \
  "$LOCAL/../../Knowledge-Base/09_Векторный-индекс" \
  "$LOCAL/../../Knowledge-Base/04_JSON" \
  "$LOCAL/../../Knowledge-Base/07_Заметки" \
  "root@$SERVER:$REMOTE/knowledge-base/"

echo "▸ База «Верифицировано»"
rsync -a -e "ssh -i $KEY" --exclude '.DS_Store' \
  "$LOCAL/../../Knowledge-Base-Верифицировано/" \
  "root@$SERVER:$REMOTE/knowledge-base-verified/"

echo "▸ Права и запуск"
ssh_do "chown -R enso:enso $REMOTE && systemctl start enso && sleep 5 && systemctl is-active enso"
ssh_do "curl -s -m 10 http://127.0.0.1:3000/api/health | head -c 200"
echo
echo "Готово. Сервер на маке остановлен намеренно: две копии на одной базе разъедутся."
