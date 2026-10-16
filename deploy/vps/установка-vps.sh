#!/usr/bin/env bash
# Разворачивание Enso-nexus на чистом сервере Ubuntu.
#
# Имена переменных здесь латиницей намеренно: bash допускает в идентификаторах
# только латиницу, и `ДОМЕН=... bash скрипт.sh` он читает как несуществующую
# команду, а не как присваивание. Комментарии и вывод — по-русски, это его не
# касается.
#
# Запускать от root на самом сервере:
#   bash установка-vps.sh
#
# Скрипт идемпотентный: повторный запуск ничего не ломает и доставляет только
# недостающее. Данные (.env, users.json, data/) он НЕ создаёт — они приезжают
# с мака отдельно, иначе платформа поднялась бы с пустым списком людей.
set -euo pipefail

APP_USER="enso"
APP_DIR="/opt/enso"
REPO="https://github.com/Ni1-1a/ENSO-Nexus.git"
DOMAIN="${DOMAIN:-}"          # задать при вызове: DOMAIN=enso-nexus.com bash установка-vps.sh

step() { echo -e "\n\033[1m▸ $*\033[0m"; }

step "1. Обновление системы"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get upgrade -y -qq

step "2. Подкачка 1 ГБ"
# На гигабайте памяти Chromium при растеризации чертежа уходит в 400–500 МБ и
# без подкачки процесс убивает OOM-killer посреди анализа. Своп медленный, но
# он превращает «прогон умер» в «прогон отработал медленнее».
# Гигабайт, а не два: диска всего 8,6 ГБ, и каждый гигабайт свопа — это
# гигабайт, которого не хватит загрузкам проектов.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  sysctl -w vm.swappiness=10 > /dev/null
  grep -q 'vm.swappiness' /etc/sysctl.conf || echo 'vm.swappiness=10' >> /etc/sysctl.conf
fi
free -h | head -2

step "3. Программы, которые платформа вызывает напрямую"
# poppler — счёт страниц и нарезка сканов; libredwg — чтение DWG;
# без них платформа не падает, но теряет разбор сканов и DWG на входе.
# Обязательное — без него сервер не поднимется вовсе
apt-get install -y -qq curl git nginx ufw fail2ban ca-certificates gnupg sqlite3

# Необязательное ставим по одному и НЕ роняем установку, если пакета нет.
# На Ubuntu 26.04 (resolute) libredwg в репозиториях отсутствует вовсе — при
# общей команде apt отдаёт ошибку и `set -e` обрывает весь скрипт на середине.
for pkg in poppler-utils libredwg-tools; do
  apt-get install -y -qq "$pkg" 2>/dev/null && echo "  $pkg — поставлен" \
    || echo "  $pkg — НЕТ в репозиториях этой Ubuntu"
done
pdfinfo -v 2>&1 | head -1 || echo "  poppler недоступен: не будет счёта страниц и нарезки сканов"
command -v dwg2dxf > /dev/null \
  && dwg2dxf --version 2>&1 | head -1 \
  || echo "  dwg2dxf недоступен: DWG на входе читаться не будет, только DXF"

step "4. Node 24"
# Встроенный node:sqlite (на нём вся база платформы) появился в 22.5;
# в репозиториях Ubuntu версия часто старее, поэтому ставим из NodeSource.
if ! node -v 2>/dev/null | grep -qE '^v(2[4-9]|[3-9][0-9])'; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash - > /dev/null 2>&1
  apt-get install -y -qq nodejs
fi
node -v
node -e "require('node:sqlite'); console.log('node:sqlite на месте')"

step "5. Пользователь и каталог"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$APP_USER"
mkdir -p "$APP_DIR"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

step "6. Код"
if [ -d "$APP_DIR/.git" ]; then
  sudo -u "$APP_USER" git -C "$APP_DIR" pull --ff-only
else
  sudo -u "$APP_USER" git clone --depth 1 "$REPO" "$APP_DIR"
fi

step "7. Зависимости"
cd "$APP_DIR"
sudo -u "$APP_USER" npm ci --omit=dev 2>&1 | tail -3

step "8. Chromium для Playwright"
# 450 МБ на диске из десяти доступных — считаем осознанно. Без него отчёт
# останется в SVG: платформа это переживает, но картинок в результате не будет.
if sudo -u "$APP_USER" npx playwright install --with-deps chromium 2>&1 | tail -2; then
  echo "  Chromium установлен"
else
  echo "  Chromium не встал — отчёты будут без растровых картинок"
fi

step "9. Служба systemd"
cat > /etc/systemd/system/enso.service <<UNIT
[Unit]
Description=Enso-nexus
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node --env-file-if-exists=.env server/index.js
Restart=always
RestartSec=5
# Анализ идёт минутами: гасить процесс по таймауту нельзя
TimeoutStopSec=30
StandardOutput=append:$APP_DIR/logs/server.log
StandardError=append:$APP_DIR/logs/server.err.log

[Install]
WantedBy=multi-user.target
UNIT
mkdir -p "$APP_DIR/logs" && chown "$APP_USER:$APP_USER" "$APP_DIR/logs"
systemctl daemon-reload
systemctl enable enso > /dev/null

step "10. nginx"
cat > /etc/nginx/sites-available/enso <<NGINX
server {
    listen 80;
    server_name ${DOMAIN:-_};

    # Чертежи и сканы: 25 МБ на файл, 60 МБ на сессию — стандартного лимита мало
    client_max_body_size 80m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        # Анализ отвечает минутами, поток прогресса не должен рваться
        proxy_read_timeout 900s;
        proxy_send_timeout 900s;
        proxy_buffering off;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/enso /etc/nginx/sites-enabled/enso
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

step "11. Файрвол"
ufw allow OpenSSH > /dev/null
ufw allow 'Nginx Full' > /dev/null
ufw --force enable > /dev/null
ufw status | head -6

echo
echo "════════════════════════════════════════════════"
echo " Установлено. Чего ещё не хватает:"
echo "   • .env, users.json и data/ — перенести с мака"
echo "   • сертификат: certbot --nginx -d ${DOMAIN:-ваш-домен}"
echo "   • Tailscale, если модели остаются на маке"
echo " Запуск после переноса данных:  systemctl start enso"
echo "════════════════════════════════════════════════"
