# claude.ucdatasystems.com

Collaboration site where invited customers chat with Claude about shared project files.

## Server layout

- Repo: `/opt/claude-collab` (root owned, cloned with the root deploy key)
- App user: `collab`, home `/var/lib/claude-collab`, uploads in `/var/lib/claude-collab/uploads`
- Web app: PM2 as `collab`, port 3010
- MCP server: `deploy/mcp`, systemd unit `claude-collab-mcp`, port 3100, settings in `/etc/claude-collab/mcp.env`
- Daily model check: `/etc/cron.d/claude-collab` runs `scripts/sync-models.js` at 6 AM (log: `journalctl -t claude-collab-models`)
- nginx: `deploy/nginx/claude.ucdatasystems.com.conf`
- Database: local PostgreSQL, database and login `claude_collab` (made by the MCP installer)

## New server

1. Launch Ubuntu 24.04, open ports 22, 80 and 443, point DNS at it.
2. Add a root deploy key to this repo and clone it to `/opt/claude-collab`.
3. `sudo CERTBOT_EMAIL=you@example.com bash /opt/claude-collab/deploy/setup-server.sh`

That installs Node, PostgreSQL, nginx with HTTPS, the firewall, the `collab` user and the MCP
server (`deploy/mcp/install.sh`), and prints the MCP connector URL. Treat it like a password.

## Install or update the web app

```
cd /opt/claude-collab && sudo git pull && sudo bash deploy/install.sh
```

First run only, name the first superuser (a one time password is printed once):

```
cd /opt/claude-collab && sudo SEED_SUPERADMIN_EMAIL=you@example.com bash deploy/install.sh
```

The script makes `.env` (secrets generated, never printed), installs packages, runs migrations
and seeds, starts the app under PM2 and checks `/health`. It is safe to run again.

## After the first sign in

Everything else is set in the site, under Administration:

- Settings, Claude: paste the Anthropic API key (Console key, billed to that Console account).
- Settings, Email: pick Amazon SES and set the from address and region.
- Models: prices used for the cost estimate, and the model new chats start with.
- Users: add people. The invite link is emailed and also shown to copy.

## Development

Stack: Node, Express, EJS, Knex on PostgreSQL, Tailwind CSS v4. See `CLAUDE.md` for the rules
and `DECISIONS.md` for why things are the way they are. The built CSS (`public/css/app.css`)
and vendor files are committed, so the server never builds: after changing a view or
`assets/app.css` run `npm run build:css` and commit the result.
