# claude.ucdatasystems.com

Collaboration site where invited customers chat with Claude about shared project files.

## Server layout

- Repo: `/opt/claude-collab` (root owned, cloned with the root deploy key)
- App user: `collab`, home `/var/lib/claude-collab`, uploads in `/var/lib/claude-collab/uploads`
- Web app: PM2 as `collab`, port 3010
- MCP server: `deploy/mcp`, systemd unit `claude-collab-mcp`, port 3100, settings in `/etc/claude-collab/mcp.env`
- nginx: `deploy/nginx/claude.ucdatasystems.com.conf`
- Database: local PostgreSQL, database and login `claude_collab` (made by the MCP installer)

## MCP install

```
sudo bash /opt/claude-collab/deploy/mcp/install.sh
```

It prints the connector URL. Treat it like a password.
