#!/usr/bin/env bash
# Installs or re-deploys the claude.ucdatasystems.com web app on this server. Safe to run again:
# every step checks first, and .env, the database, its data and uploaded files are kept.
#
# Run:  cd /opt/claude-collab && sudo git pull && sudo bash deploy/install.sh
# First run only: the first superuser's email comes from the environment, and so may a one time
# password (never the command line arguments). With no password a random one is printed once:
#   sudo SEED_SUPERADMIN_EMAIL=you@example.com bash deploy/install.sh
#
# Needs what deploy/setup-server.sh and deploy/mcp/install.sh set up: Node, pm2, PostgreSQL with
# the claude_collab role and database, the collab user (home /var/lib/claude-collab),
# /etc/claude-collab/mcp.env, nginx and the certificate.
set -Eeuo pipefail
trap 'echo "install.sh failed at line $LINENO: $BASH_COMMAND" >&2' ERR

APP_DIR=/opt/claude-collab
APP_USER=collab
APP_HOME=/var/lib/claude-collab
ENV_FILE="$APP_DIR/.env"
MCP_ENV=/etc/claude-collab/mcp.env
DB_NAME=claude_collab
SITE=claude.ucdatasystems.com
APP_PORT=3010

[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
cd "$APP_DIR"

# 1. .env, made once from the template. The database password is the one deploy/mcp/install.sh
#    gave the claude_collab role. Secrets are generated here and never printed.
if [ ! -f "$ENV_FILE" ]
then
    PG_PASSWORD="$(sed -n "s/^PG_PASSWORD='\(.*\)'\$/\1/p" "$MCP_ENV")"
    [ -n "$PG_PASSWORD" ] || { echo "no PG_PASSWORD in $MCP_ENV" >&2; exit 1; }
    # umask in a subshell only: left set, it made node_modules unreadable to the app user.
    ( umask 077
    sed -e "s|^SESSION_SECRET=.*|SESSION_SECRET=$(openssl rand -hex 32)|" \
        -e "s|^SETTINGS_KEY=.*|SETTINGS_KEY=$(openssl rand -hex 32)|" \
        -e "s|^DB_PASSWORD=.*|DB_PASSWORD=$PG_PASSWORD|" \
        -e "s|^SEED_SUPERADMIN_EMAIL=.*|SEED_SUPERADMIN_EMAIL=${SEED_SUPERADMIN_EMAIL:-}|" \
        -e "s|^SEED_SUPERADMIN_NAME=.*|SEED_SUPERADMIN_NAME=${SEED_SUPERADMIN_NAME:-}|" \
        .env.example > "$ENV_FILE" )
    if [ -n "${SEED_SUPERADMIN_PASSWORD:-}" ]
    then
        sed -i '/^SEED_SUPERADMIN_PASSWORD=/d' "$ENV_FILE"
        printf 'SEED_SUPERADMIN_PASSWORD=%s\n' "$SEED_SUPERADMIN_PASSWORD" >> "$ENV_FILE"
    fi
    echo "== .env created"
fi
chown root:"$APP_USER" "$ENV_FILE"
chmod 640 "$ENV_FILE"

# 2. Uploaded files live outside the repo, owned by the app user.
install -d -o "$APP_USER" -g "$APP_USER" -m 750 "$APP_HOME/uploads"

# 3. citext (migration 0001) needs a superuser to create; the claude_collab role is not one.
runuser -u postgres -- psql -d "$DB_NAME" -v ON_ERROR_STOP=1 -qc "CREATE EXTENSION IF NOT EXISTS citext" >/dev/null

# 4. Packages, then migrations and seeds as the app user. The app user must be able to read them.
#    pdftotext and pdfinfo (poppler-utils) read the text out of uploaded PDFs.
#    tesseract (tesseract-ocr) reads scanned pages (services/ocr.js).
if ! command -v pdftotext >/dev/null || ! command -v tesseract >/dev/null
then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq poppler-utils tesseract-ocr >/dev/null
fi
npm ci --omit=dev --no-audit --no-fund
chmod -R go+rX node_modules
runuser -u "$APP_USER" -- env -i HOME="$APP_HOME" PATH="$PATH" node scripts/migrate.js
runuser -u "$APP_USER" -- env -i HOME="$APP_HOME" PATH="$PATH" node scripts/seed.js

# 5. pm2 and the app always run inside the pm2-collab service, never as children of whatever ran this
#    script: a pm2 started from the MCP server used to die whenever that service restarted. systemd
#    starts the service again however pm2 ends. ExecStartPre clears a pm2 that something else started
#    outside the service, and ExecStart reads ecosystem.config.js, so no saved process list is needed.
PM2_UNIT=pm2-$APP_USER
cat > /etc/systemd/system/$PM2_UNIT.service <<UNIT_EOF
[Unit]
Description=claude.ucdatasystems.com web app (pm2)
Documentation=https://pm2.keymetrics.io/
After=network.target postgresql.service
StartLimitIntervalSec=0

[Service]
Type=forking
User=$APP_USER
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
Environment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=PM2_HOME=$APP_HOME/.pm2
PIDFile=$APP_HOME/.pm2/pm2.pid
ExecStartPre=-/usr/bin/env pm2 kill
ExecStart=/usr/bin/env pm2 start $APP_DIR/ecosystem.config.js
ExecReload=/usr/bin/env pm2 reload all
ExecStop=/usr/bin/env pm2 kill
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT_EOF
systemctl daemon-reload
systemctl enable $PM2_UNIT >/dev/null 2>&1
if systemctl is-active --quiet $PM2_UNIT
then
    # env -i so no root environment reaches the app.
    runuser -u "$APP_USER" -- env -i HOME="$APP_HOME" PATH="$PATH" pm2 startOrReload ecosystem.config.js
else
    systemctl start $PM2_UNIT
fi

# 6. nginx site, checked before it is loaded.
if ! cmp -s deploy/nginx/$SITE.conf /etc/nginx/sites-available/$SITE
then
    cp /etc/nginx/sites-available/$SITE /etc/nginx/sites-available/$SITE.bak 2>/dev/null || true
    cp deploy/nginx/$SITE.conf /etc/nginx/sites-available/$SITE
    ln -sf /etc/nginx/sites-available/$SITE /etc/nginx/sites-enabled/$SITE
    if ! nginx -t
    then
        echo "nginx -t failed; putting the old site back" >&2
        cp /etc/nginx/sites-available/$SITE.bak /etc/nginx/sites-available/$SITE
        exit 1
    fi
    systemctl reload nginx
    echo "== nginx site updated"
fi

# nginx ships with no restart setting, so a crash would leave it down.
install -d /etc/systemd/system/nginx.service.d
printf '[Service]\nRestart=on-failure\nRestartSec=5\n' > /etc/systemd/system/nginx.service.d/restart.conf
systemctl daemon-reload

# 7. Daily jobs, run by cron as the app user (times are the server's own). Output goes to the
#    system log: journalctl -t claude-collab-models
cat > /etc/cron.d/claude-collab <<CRON_EOF
# Written by $APP_DIR/deploy/install.sh; changes made here are lost.
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
0 6 * * * $APP_USER cd $APP_DIR && node scripts/sync-models.js 2>&1 | logger -t claude-collab-models
CRON_EOF
chmod 644 /etc/cron.d/claude-collab

# 8. Health.
for i in $(seq 1 20)
do
    if curl -fs http://127.0.0.1:$APP_PORT/health
    then
        echo
        echo "== done"
        exit 0
    fi
    sleep 1
done
echo "the app did not report healthy; see: cd $APP_DIR && sudo runuser -u $APP_USER -- pm2 logs web" >&2
exit 1
