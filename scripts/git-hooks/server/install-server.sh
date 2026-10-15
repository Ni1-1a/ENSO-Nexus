#!/bin/sh
# Установка приёма пушей на сервере (этап 5, решение владельца 07.10.2026).
# Запускать от root на VPS из каталога с этими файлами:
#   sh install-server.sh /path/to/enso-vps.pub
# Делает идемпотентно: bare-репозиторий /opt/enso.git (владелец enso), хуки
# pre-receive/post-receive + tree-hash.sh/verdict-of.sh, ключ ssh для enso,
# sudo без пароля только на перезапуск службы enso.
set -eu
PUB="${1:?нужен путь к публичному ключу ssh для пользователя enso}"
REPO=/opt/enso.git
APP=/opt/enso
here=$(cd "$(dirname "$0")" && pwd)
id enso >/dev/null
[ -d "$REPO" ] || { install -d -o enso -g enso -m 750 "$REPO"; sudo -u enso git init --bare -q "$REPO"; echo "создан $REPO"; }
sudo -u enso git --git-dir="$REPO" symbolic-ref HEAD refs/heads/main
install -o enso -g enso -m 755 "$here/pre-receive" "$here/post-receive" "$here/tree-hash.sh" "$here/verdict-of.sh" "$REPO/hooks/"
echo "хуки установлены в $REPO/hooks"
install -d -o enso -g enso -m 700 "$APP/.ssh"
if [ -f "$APP/.ssh/authorized_keys" ] && grep -qF "$(cut -d' ' -f2 "$PUB")" "$APP/.ssh/authorized_keys"; then echo "ключ enso уже есть"; else cat "$PUB" >> "$APP/.ssh/authorized_keys"; echo "ключ enso добавлен"; fi
chown enso:enso "$APP/.ssh/authorized_keys"; chmod 600 "$APP/.ssh/authorized_keys"
printf 'enso ALL=(root) NOPASSWD: /usr/bin/systemctl restart enso, /usr/bin/systemctl status enso\n' > /etc/sudoers.d/enso-restart
chmod 440 /etc/sudoers.d/enso-restart && visudo -cf /etc/sudoers.d/enso-restart >/dev/null && echo "sudo для enso: только restart/status enso"
command -v node >/dev/null || echo "✖ на сервере нет node — verdict-of.sh не сможет прочитать отчёт"
echo "готово: remote на маке — enso@$(hostname -I 2>/dev/null | awk '{print $1}'):$REPO"
