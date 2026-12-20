#!/usr/bin/env bash
# Installs the claude.ucdatasystems.com MCP server. Needs Node 22 or later, PostgreSQL, the collab
# user and the repo cloned to /opt/claude-collab. Safe to run again: the token and database password
# are kept. Ported from the BitWit installer.
#
# Run:  sudo bash /opt/claude-collab/deploy/mcp/install.sh
#
# Settings:  /etc/claude-collab/mcp.env, root only
# Service:   claude-collab-mcp under systemd, on 127.0.0.1:3100; nginx passes /mcp/ to it
# Logs:      journalctl -u claude-collab-mcp
set -Eeuo pipefail
trap 'printf "\nmcp install: stopped at line %s: %s\n" "$LINENO" "$BASH_COMMAND" >&2' ERR

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MCP_DIR="$APP_DIR/deploy/mcp"
APP_USER=collab
APP_HOME=/var/lib/claude-collab
APP_PORT=3010
ENV_DIR=/etc/claude-collab
ENV_FILE="$ENV_DIR/mcp.env"
UNIT=/etc/systemd/system/claude-collab-mcp.service
PORT=3100
DOMAIN=claude.ucdatasystems.com
DB_NAME=claude_collab
DB_USER=claude_collab

[ "$(id -u)" -eq 0 ] || { echo "run as root: sudo bash $0" >&2; exit 1; }
id "$APP_USER" >/dev/null 2>&1 || { echo "user $APP_USER is missing" >&2; exit 1; }

cd "$MCP_DIR"
npm ci --omit=dev --no-fund --no-audit
install -d -o "$APP_USER" -g "$APP_USER" -m 750 "$APP_HOME/script-logs"
install -d -m 700 "$ENV_DIR"

if [ ! -f "$ENV_FILE" ]
then
    (
        umask 077
        printf 'PORT=%s\n' "$PORT"
        printf 'APP_DIR=%s\n' "$APP_DIR"
        printf 'PATH_TOKENS=jeff:%s\n' "$(openssl rand -hex 32)"
        printf 'PG_HOST=127.0.0.1\n'
        printf 'PG_PORT=5432\n'
        printf 'PG_DATABASE=%s\n' "$DB_NAME"
        printf 'PG_USER=%s\n' "$DB_USER"
        printf "PG_PASSWORD='%s'\n" "$(openssl rand -hex 24)"
    ) > "$ENV_FILE.tmp"
    mv "$ENV_FILE.tmp" "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

# Database login and database, made once. The password is the one in mcp.env; the app's own .env
# can use the same login later.
PG_PASSWORD="$(sed -n "s/^PG_PASSWORD='\(.*\)'\$/\1/p" "$ENV_FILE")"
if [ -z "$(runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = '$DB_USER'")" ]
then
    runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c "CREATE ROLE $DB_USER LOGIN PASSWORD '$PG_PASSWORD'" >/dev/null
fi
if [ -z "$(runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'")" ]
then
    runuser -u postgres -- createdb -O "$DB_USER" "$DB_NAME"
fi

cat > "$UNIT" <<UNIT_EOF
[Unit]
Description=claude.ucdatasystems.com MCP server
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
EnvironmentFile=$ENV_FILE
Environment=PATH=/usr/bin:/bin:/usr/local/bin:/usr/sbin:/sbin:/snap/bin
Environment=NODE_ENV=production
Environment=APP_USER=$APP_USER
Environment=APP_HOME=$APP_HOME
Environment=APP_PORT=$APP_PORT
WorkingDirectory=$MCP_DIR
ExecStart=/usr/bin/env node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT_EOF
systemctl daemon-reload
systemctl enable claude-collab-mcp >/dev/null 2>&1
systemctl restart claude-collab-mcp

for _ in $(seq 1 15)
do
    if curl -fs -o /dev/null "http://127.0.0.1:$PORT/health"
    then
        break
    fi
    sleep 1
done
curl -fs "http://127.0.0.1:$PORT/health" >/dev/null || { echo "the MCP server did not start; see: journalctl -u claude-collab-mcp" >&2; exit 1; }

TOKEN="$(sed -n 's/^PATH_TOKENS=jeff://p' "$ENV_FILE")"
echo ""
echo "MCP server is running. Add this as a custom connector. Treat it like a password:"
echo "  https://$DOMAIN/mcp/$TOKEN"
