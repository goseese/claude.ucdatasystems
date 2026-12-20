# claude.ucdatasystems.com

Invite only site where UC Data Systems customers chat with Claude about shared projects.
Node, Express, EJS (express-ejs-layouts), Knex on PostgreSQL, PM2, nginx. Patterned on
goseese/thebitwit; when in doubt, do it the way that repo does.

## Rules

- Allman braces, four spaces, double quotes, in all JavaScript, SQL and shell.
- No em dashes anywhere: code, comments, pages, emails.
- Never read, print, edit or commit a real `.env`. Secrets never go on a command line.
- Never rotate `SETTINGS_KEY`: it decrypts the saved API key and mail passwords.
- Costs are for superusers only. Never select, render or send cost, token counts or a reply's
  error text to a user who is not a superuser (routes/chats.js, services/chats.js `showCost`).
- Sharing is by exact email only. No user search, no user list, for anyone but a superuser.
- Access goes through `services/access.js`. Denied and missing both answer 404 (`notFoundError()`).
- Every POST carries the CSRF token (`_csrf` field or `x-csrf-token` header).
- Migrations are forward only `migrations/NNNN_name.sql`, no literal question marks in them.
  Never edit one that has run on the server; add the next number.
- Operational settings live in the settings table (seeds/0001_site_settings.js), not `.env`.
- The server never builds. After changing a view or `assets/app.css`: `npm run build:css`,
  commit `public/css/app.css`. After changing icons or vendor files: `npm run build:vendor`.
- Words on pages are for people who are not technical: plain, short, no jargon.

## Layout

- `app.js` boot: listen, database, migrations, seeds, settings, then routes.
- `routes/` auth, chats, projects, profile, admin. `services/` the work behind them:
  `access` who may see what, `files` and `projectFiles` uploads and text extraction,
  `context` what is sent to Claude, `claude` the API call and cost, `chats` send, limits, alerts.
- `views/` pages, `assets/app.css` Tailwind source with the Syndron tokens, `public/` what is served.
- `deploy/` `setup-server.sh` (new server), `install.sh` (install or update the app),
  `mcp/` (the MCP server Claude uses to reach the server), `nginx/`.

## Deploy

Push to `main`, then the MCP `deploy` tool, or on the server:
`cd /opt/claude-collab && sudo git pull && sudo bash deploy/install.sh`.
