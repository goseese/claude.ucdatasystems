# claude.ucdatasystems.com

Collaboration site where invited customers chat with Claude about shared project files.

## Server layout

- Repo: `/opt/claude-collab` (root owned, cloned with the root deploy key)
- App user: `collab`, home `/var/lib/claude-collab`, uploads in `/var/lib/claude-collab/uploads`
- Web app: PM2 as `collab`, port 3010
- MCP server: `deploy/mcp`, systemd unit `claude-collab-mcp`, port 3100, settings in `/etc/claude-collab/mcp.env`
- nginx: `deploy/nginx/claude.ucdatasystems.com.conf`
- Database: local PostgreSQL, database and login `claude_collab` (made by the MCP installer)

## New server

1. Launch Ubuntu 24.04, open ports 22, 80 and 443, point DNS at it.
2. Add a root deploy key to this repo and clone it to `/opt/claude-collab`.
3. `sudo CERTBOT_EMAIL=you@example.com bash /opt/claude-collab/deploy/setup-server.sh`

That installs Node, PostgreSQL, nginx with HTTPS, the firewall, the `collab` user and the MCP
server (`deploy/mcp/install.sh`), and prints the MCP connector URL. Treat it like a password.
The web app is installed by `deploy/install.sh` once it exists.
