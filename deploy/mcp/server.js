// MCP server for the claude.ucdatasystems.com box: SQL, deploy, git pull, logs, status, process
// control, operator scripts and a root shell. It runs as root under systemd and listens on loopback
// only; nginx passes /mcp/ to it. Settings come from /etc/claude-collab/mcp.env (deploy/mcp/install.sh).
// Ported from the BitWit MCP server.
const fs = require("fs");
const { execFile, spawn } = require("child_process");
const express = require("express");
const { Pool } = require("pg");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");

const ROW_CAP = 500;
const TIMEOUT_MS = 30000;
const OUT_CAP = 100000;
const APP_DIR = process.env.APP_DIR || "/opt/claude-collab";
const APP_USER = process.env.APP_USER || "collab";
const APP_HOME = process.env.APP_HOME || "/var/lib/claude-collab";
const APP_PORT = Number(process.env.APP_PORT || 3010);
const MCP_UNIT = "claude-collab-mcp";
const PG_UNIT = "postgresql";
const PM2_UNIT = "pm2-" + APP_USER;
const SCRIPT_DIR = APP_DIR + "/scripts";
const LOG_DIR = APP_HOME + "/script-logs";
// A pm2 process name, or one of the system services below.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,49}$/;
const SYSTEM = [ "nginx", "postgres", "mcp" ];

// Local PostgreSQL over TCP; the login is written to mcp.env by install.sh.
const pgPool = new Pool(
{
    host: process.env.PG_HOST || "127.0.0.1",
    port: Number(process.env.PG_PORT || 5432),
    database: process.env.PG_DATABASE,
    user: process.env.PG_USER,
    password: process.env.PG_PASSWORD,
    max: 3,
    statement_timeout: TIMEOUT_MS,
    application_name: "claude-collab-mcp"
});
pgPool.on("error", (err) => { console.error("pg pool: " + err.message); });

function pack(res, elapsedMs, extra)
{
    const last = Array.isArray(res) ? res[res.length - 1] : res;
    const rows = last.rows || [];
    const capped = rows.length > ROW_CAP;
    const out = Object.assign({ command: last.command, row_count: last.rowCount, truncated: capped, elapsed_ms: elapsedMs }, extra || {}, { rows: capped ? rows.slice(0, ROW_CAP) : rows });
    return { content: [ { type: "text", text: JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v)) } ] };
}

// Runs SQL in one transaction. Reads use a READ ONLY transaction, so a write is refused by
// PostgreSQL itself. Writes roll back unless dry_run is false.
async function runPg(sql, mode, dryRun)
{
    const client = await pgPool.connect();
    const t0 = Date.now();
    try
    {
        await client.query(mode === "read" ? "BEGIN TRANSACTION READ ONLY" : "BEGIN");
        const res = await client.query(sql);
        const commit = mode === "write" && dryRun === false;
        await client.query(commit ? "COMMIT" : "ROLLBACK");
        return pack(res, Date.now() - t0, mode === "write" ? { committed: commit } : null);
    }
    catch (err)
    {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    }
    finally
    {
        client.release();
    }
}

function cap(s)
{
    return s.length > OUT_CAP ? s.slice(0, OUT_CAP) + `\n... (cut, ${s.length} chars in all)` : s;
}

function run(cmd, args, opts)
{
    return new Promise((resolve) =>
    {
        execFile(cmd, args, { cwd: opts && opts.cwd || APP_DIR, timeout: opts && opts.timeout || 60000, maxBuffer: 8 * 1024 * 1024, env: opts && opts.env || { PATH: process.env.PATH, HOME: "/root", CI: "1" } }, (err, stdout, stderr) =>
        {
            resolve({ ok: !err, code: err ? err.code : 0, out: cap((stdout + stderr).trim()) });
        });
    });
}

// Runs a command as the app user with a clean environment, so this process's database password is
// never handed on. pm2 passes the caller's environment to the apps it starts.
function asApp(cmd, args, opts)
{
    const env = [ "env", "-i", "HOME=" + APP_HOME, "PATH=" + process.env.PATH ];
    return run("runuser", [ "-u", APP_USER, "--", ...env, cmd, ...args ], opts);
}

async function pm2Active()
{
    return (await run("systemctl", [ "is-active", PM2_UNIT ])).ok;
}

// A pm2 command starts a pm2 of its own when none is running, and that one would belong to this
// service and die with it. So the pm2 service is started first; that does nothing when it is up.
async function pm2(args, opts)
{
    const r = await run("systemctl", [ "start", PM2_UNIT ]);
    if (!r.ok) { return r; }
    return asApp("pm2", args, opts);
}

function text(obj)
{
    return { content: [ { type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 1) } ] };
}

async function appHealth()
{
    for (let i = 0; i < 30; i++)
    {
        try
        {
            const res = await fetch("http://127.0.0.1:" + APP_PORT + "/health");
            const body = await res.text();
            if (res.ok) { return body; }
            if (body.includes("boot failed")) { return "not healthy: " + body; }
        }
        catch (err) { /* still starting */ }
        await new Promise((r) => setTimeout(r, 1000));
    }
    return "no healthy answer after 30 seconds";
}

async function gitPull()
{
    const before = (await run("git", [ "log", "-1", "--format=%h %s" ])).out;
    const r = await run("git", [ "pull", "--ff-only" ], { timeout: 120000 });
    const after = (await run("git", [ "log", "-1", "--format=%h %s" ])).out;
    return text({ ok: r.ok, before: before, after: after, out: r.out });
}

// The app is not written yet, so each app step runs only once its file exists.
async function deploy(ref)
{
    // Starts with a letter or digit, so a ref can never be read as a git option.
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/.test(ref)) { throw new Error("Bad ref"); }
    const log = [];
    const step = async (label, runner, cmd, args, opts) =>
    {
        const r = await runner(cmd, args, opts);
        log.push(`== ${label} (${r.ok ? "ok" : "exit " + r.code})\n${r.out}`);
        if (!r.ok) { throw new Error(log.join("\n\n")); }
        return r.out;
    };
    const has = (p) => fs.existsSync(`${APP_DIR}/${p}`);
    const before = (await run("git", [ "rev-parse", "HEAD" ])).out;
    await step("fetch", run, "git", [ "fetch", "--all", "--prune", "--tags" ], { timeout: 120000 });
    const isBranch = (await run("git", [ "show-ref", "--verify", "--quiet", `refs/remotes/origin/${ref}` ])).ok;
    if (isBranch) { await step("checkout", run, "git", [ "checkout", "-B", ref, `origin/${ref}` ]); }
    else { await step("checkout", run, "git", [ "checkout", "--detach", ref ]); }
    const after = await step("head", run, "git", [ "log", "-1", "--format=%h %s" ]);
    if (has("package-lock.json"))
    {
        const lockChanged = !before || !(await run("git", [ "diff", "--quiet", before, "HEAD", "--", "package-lock.json" ])).ok || !has("node_modules");
        if (lockChanged) { await step("npm ci", run, "npm", [ "ci", "--omit=dev", "--no-audit", "--no-fund" ], { timeout: 600000 }); }
        else { log.push("== npm ci skipped (package-lock unchanged)"); }
    }
    if (has("scripts/migrate.js")) { await step("migrate", asApp, "node", [ "scripts/migrate.js" ], { timeout: 600000 }); }
    if (has("scripts/seed.js")) { await step("seed", asApp, "node", [ "scripts/seed.js" ], { timeout: 120000 }); }
    if (has("ecosystem.config.js"))
    {
        await step("pm2 startOrReload", (cmd, args) => pm2(args), "pm2", [ "startOrReload", "ecosystem.config.js" ]);
        log.push("== health\n" + await appHealth());
    }
    else
    {
        log.push("== no ecosystem.config.js yet, so no app was started");
    }
    const notes = before ? (await run("git", [ "diff", "--name-only", before, "HEAD", "--", "deploy" ])).out : "";
    if (notes) { log.push("== deploy/ changed, so nginx, the installer or this MCP server may need a manual update:\n" + notes); }
    return text(`deployed ${after}\n\n${log.join("\n\n")}`);
}

async function logs(service, lines)
{
    if (!NAME_RE.test(service)) { throw new Error("bad service name"); }
    const n = String(Math.min(Math.max(Number(lines) || 100, 1), 2000));
    if (service === "mcp")
    {
        return text((await run("journalctl", [ "-u", MCP_UNIT, "-n", n, "--no-pager" ])).out);
    }
    if (service === "nginx")
    {
        return text((await run("tail", [ "-n", n, "/var/log/nginx/error.log" ])).out);
    }
    if (service === "nginx-access")
    {
        return text((await run("tail", [ "-n", n, "/var/log/nginx/access.log" ])).out);
    }
    if (service === "postgres")
    {
        return text((await run("bash", [ "-c", `tail -n ${n} /var/log/postgresql/postgresql-*-main.log` ])).out);
    }
    if (!(await pm2Active()))
    {
        return text(`${PM2_UNIT} is not running. Its log files are in ${APP_HOME}/.pm2/logs; see also: journalctl -u ${PM2_UNIT}`);
    }
    return text((await asApp("pm2", [ "logs", service, "--lines", n, "--nostream", "--raw" ])).out);
}

async function status()
{
    const active = await pm2Active();
    const list = active ? await asApp("pm2", [ "jlist" ]) : { out: PM2_UNIT + " is not running" };
    let procs = [];
    try { procs = JSON.parse(list.out).map((p) => ({ name: p.name, status: p.pm2_env.status, restarts: p.pm2_env.restart_time, uptime_s: Math.round((Date.now() - p.pm2_env.pm_uptime) / 1000), mem_mb: Math.round(p.monit.memory / 1048576), cpu: p.monit.cpu })); } catch (e) { procs = list.out; }
    const units = {};
    for (const u of [ "nginx", PG_UNIT, PM2_UNIT, MCP_UNIT ])
    {
        units[u] = (await run("systemctl", [ "is-active", u ])).out;
    }
    const disk = await run("df", [ "-h", "/" ]);
    const mem = await run("free", [ "-m" ]);
    const load = await run("uptime", []);
    const head = await run("git", [ "log", "-1", "--format=%h %s (%cr)" ]);
    return text({ app_head: head.out, services: units, processes: procs, uptime: load.out, disk: disk.out, memory: mem.out });
}

// start, stop, restart or reload a pm2 process (or "all"), nginx, postgres or this MCP server.
async function processControl(action, target)
{
    if (![ "start", "stop", "restart", "reload" ].includes(action)) { throw new Error("action must be start, stop, restart or reload"); }
    if (!NAME_RE.test(target)) { throw new Error("bad target"); }
    if (target === "mcp")
    {
        if (action !== "restart") { throw new Error("the MCP server can only be restarted from here"); }
        // Restarting now would cut off this answer, so systemd does it 2 seconds from now.
        const r = await run("systemd-run", [ "--on-active=2", "--unit=claude-collab-mcp-restart-" + Date.now(), "systemctl", "restart", MCP_UNIT ]);
        return text({ ok: r.ok, out: r.out || "the MCP server restarts in 2 seconds" });
    }
    if (target === "nginx")
    {
        if (action === "restart" || action === "reload" || action === "start")
        {
            const t = await run("nginx", [ "-t" ]);
            if (!t.ok) { return text({ ok: false, step: "nginx -t", out: t.out }); }
        }
        const r = await run("systemctl", [ action, "nginx" ]);
        return text({ ok: r.ok, out: r.out });
    }
    if (target === "postgres")
    {
        const r = await run("systemctl", [ action, PG_UNIT ]);
        return text({ ok: r.ok, out: r.out });
    }
    if (action === "start" && target !== "all")
    {
        // A process pm2 has never seen is started from the app's ecosystem file.
        let known = false;
        try
        {
            known = JSON.parse((await pm2([ "jlist" ])).out).some((p) => p.name === target);
        }
        catch (e) { /* pm2 not answering; let pm2 start report it */ }
        if (!known)
        {
            const r = await pm2([ "start", "ecosystem.config.js", "--only", target ]);
            return text({ ok: r.ok, out: r.out });
        }
    }
    const r = await pm2([ action, target ]);
    return text({ ok: r.ok, out: r.out });
}

// Runs a command line as root through bash, in the app folder unless told otherwise. The
// environment is clean, so the database password in this process is not handed on.
async function shell(command, timeoutS, cwd)
{
    const t = Math.min(Math.max(Number(timeoutS) || 60, 1), 900) * 1000;
    const dir = cwd || APP_DIR;
    if (!fs.existsSync(dir)) { throw new Error("no such folder: " + dir); }
    const r = await run("bash", [ "-c", command ], { cwd: dir, timeout: t, env: { PATH: process.env.PATH, HOME: "/root", LANG: "C.UTF-8", DEBIAN_FRONTEND: "noninteractive" } });
    return text(`exit ${r.code}\n${r.out}`);
}

// Runs one script from scripts/ as the app user, in the background, logging to script-logs/<name>.log
// so a long pass survives the request. Returns the pid; read the log with run_log.
async function runScript(name, args)
{
    if (!/^[a-z0-9_-]+\.js$/.test(name)) { throw new Error("name must be a .js file name"); }
    const argv = (args || []).map(String);
    if (!argv.every((a) => /^[A-Za-z0-9_=,.:][-A-Za-z0-9_=,.:]{0,119}$|^--?[A-Za-z0-9][-A-Za-z0-9_=,.:]{0,118}$/.test(a))) { throw new Error("bad argument"); }
    if (!fs.existsSync(`${SCRIPT_DIR}/${name}`)) { throw new Error("no such script"); }
    const logPath = `${LOG_DIR}/${name.replace(/\.js$/, "")}.log`;
    const out = fs.openSync(logPath, "a");
    const child = spawn("runuser", [ "-u", APP_USER, "--", "env", "-i", "HOME=" + APP_HOME, "PATH=" + process.env.PATH, "node", `scripts/${name}`, ...argv ], { cwd: APP_DIR, detached: true, stdio: [ "ignore", out, out ] });
    child.unref();
    fs.closeSync(out);
    return text({ started: name, args: argv, pid: child.pid, log: logPath });
}

async function runLog(name, lines)
{
    if (!/^[a-z0-9_-]+$/.test(name)) { throw new Error("bad name"); }
    const r = await run("tail", [ "-n", String(Math.min(Math.max(Number(lines) || 100, 1), 2000)), `${LOG_DIR}/${name}.log` ]);
    const ps = await run("pgrep", [ "-af", `node scripts/${name}.js` ]);
    return text({ running: ps.ok ? ps.out : "(not running)", log: r.out });
}

async function stopScript(name)
{
    if (!/^[a-z0-9_-]+$/.test(name)) { throw new Error("bad name"); }
    const r = await run("pkill", [ "-f", `node scripts/${name}.js` ]);
    return text({ stopped: r.ok, out: r.out });
}

function buildServer()
{
    const server = new McpServer({ name: "claude-collab", version: "1.0.0" });
    server.registerTool("status", { description: "claude.ucdatasystems.com server status: nginx, postgres and MCP service state, pm2 process list, app git head, load, disk and memory.", inputSchema: {} }, () => status());
    server.registerTool("logs", { description: "Log tail. service is a pm2 process name, or nginx (error log), nginx-access, postgres or mcp.", inputSchema: { service: z.string(), lines: z.number().optional() } }, ({ service, lines }) => logs(service, lines));
    server.registerTool("process", { description: "start, stop, restart or reload a pm2 process (or all), nginx (checked with nginx -t first), postgres, or mcp (restart only, after 2 seconds).", inputSchema: { action: z.enum([ "start", "stop", "restart", "reload" ]), target: z.string().describe("pm2 process name, all, nginx, postgres or mcp") } }, ({ action, target }) => processControl(action, target));
    server.registerTool("git_pull", { description: "git pull --ff-only in /opt/claude-collab. Does not restart anything; use deploy for a full release.", inputSchema: {} }, () => gitPull());
    server.registerTool("deploy", { description: "Deploy claude.ucdatasystems.com: git fetch, checkout the branch or tag, npm ci if the lockfile changed, migrate and seed if those scripts exist, pm2 startOrReload of ecosystem.config.js, check health.", inputSchema: { ref: z.string().describe("Branch name or tag") } }, ({ ref }) => deploy(ref));
    server.registerTool("pg_query", { description: "Read-only SQL against the claude_collab PostgreSQL database (runs in a READ ONLY transaction). Returns at most 500 rows, 30 s timeout.", inputSchema: { sql: z.string().describe("The SQL to run") } }, ({ sql }) => runPg(sql, "read"));
    server.registerTool("pg_write", { description: "SQL that changes the claude_collab database, in one transaction. dry_run defaults to true and rolls back; pass dry_run false to commit. Schema changes belong in a migration once the app has them.", inputSchema: { sql: z.string(), dry_run: z.boolean().optional() } }, ({ sql, dry_run }) => runPg(sql, "write", dry_run === false ? false : true));
    server.registerTool("shell", { description: "Run a bash command line as root on the claude.ucdatasystems.com server (cwd /opt/claude-collab unless given). Timeout default 60 s, max 900 s. Output capped at 100k characters. Every call is logged.", inputSchema: { command: z.string(), timeout_s: z.number().optional(), cwd: z.string().optional() } }, ({ command, timeout_s, cwd }) => shell(command, timeout_s, cwd));
    server.registerTool("run_script", { description: "Start a script from scripts/ as the app user in the background (logs to script-logs/<name>.log).", inputSchema: { name: z.string(), args: z.array(z.string()).optional() } }, ({ name, args }) => runScript(name, args));
    server.registerTool("run_log", { description: "Tail a script's log and say whether it is still running.", inputSchema: { name: z.string(), lines: z.number().optional() } }, ({ name, lines }) => runLog(name, lines));
    server.registerTool("stop_script", { description: "Stop a running script by name (SIGTERM).", inputSchema: { name: z.string() } }, ({ name }) => stopScript(name));
    return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

// One route per token. PATH_TOKENS is "name:token,name:token". nginx keeps these paths out of its
// access log, because the token is the password.
const TOKENS = String(process.env.PATH_TOKENS || "").split(",").map((s) => s.trim()).filter(Boolean)
    .map((s) => { const i = s.indexOf(":"); return i > 0 ? { name: s.slice(0, i), token: s.slice(i + 1) } : { name: "default", token: s }; });

async function handleMcp(req, res, user)
{
    const call = req.body && req.body.method === "tools/call" && req.body.params ? req.body.params : null;
    if (call) { console.log(`${new Date().toISOString()} ${user} ${call.name} ${JSON.stringify(call.arguments || {}).slice(0, 300)}`); }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    try
    {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
    }
    catch (err)
    {
        if (!res.headersSent) { res.status(500).json({ error: err.message }); }
    }
}

for (const t of TOKENS)
{
    app.post(`/mcp/${t.token}`, (req, res) => handleMcp(req, res, t.name));
}

app.all("/mcp/*", (req, res) => { res.status(405).end(); });
app.get("/health", (req, res) => { res.json({ ok: true }); });

app.listen(Number(process.env.PORT || 3100), "127.0.0.1", () => { console.log(`claude-collab-mcp on ${process.env.PORT || 3100}`); });
