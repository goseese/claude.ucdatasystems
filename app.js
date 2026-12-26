// Boot order: env -> http listen -> db -> migrations -> seeds -> settings cache.
// Started as a trimmed copy of BitWit's app.js.
const path = require("path");
const express = require("express");
const helmet = require("helmet");
const expressLayouts = require("express-ejs-layouts");
const http = require("http");

const env = require("./config/env");
const logger = require("./config/logger");
const settings = require("./config/settings");
const migrate = require("./db/migrate");
const { knex } = require("./db/knex");
const menu = require("./nav/menu");
const pkg = require("./package.json");
const os = require("os");

// Readiness gate: HTTP listens first so pm2 and health checks see a live process; boot
// (database, migrations, seeds, settings) runs behind it. Until boot completes every request
// gets a 503 "starting"; if boot fails the process stays up, /health says why, and boot is retried.
const BOOT_RETRY_MS = 10000;
const state = { ready: false, error: null, session: null, startedAt: Date.now() };

// A rejected promise nobody awaited must not take the process down; log it and carry on.
process.on("unhandledRejection", (err) =>
{
    logger.error({ err: err && err.message ? err.message : String(err) }, "unhandled rejection");
});

async function boot()
{
    await require("./db/createDb").ensureDatabase(logger);   // no-op when it exists or the login cannot create it
    await knex.raw("SELECT 1");
    logger.info({ host: env.db.host, db: env.db.name }, "database reachable");

    // One process on this server: it migrates and seeds behind the 503 "starting" page.
    const pending = await migrate.pending();
    if (pending.length > 0)
    {
        if (!env.autoMigrate)
        {
            throw new Error("pending migrations: " + pending.join(", ") + " (run npm run migrate)");
        }
        await migrate.run(logger);
    }
    await require("./seeds").run(logger);     // idempotent; first boot creates the superadmin
    await settings.reload();
    state.session = await require("./middleware/session").build();
    require("fs").mkdirSync(env.uploadDir, { recursive: true });
    // A reply that was being written when the process last stopped can never finish.
    await knex("chats").whereNotNull("busy_epoch").update({ busy_epoch: null });
    // Scanned PDFs that were being read carry on from the page they had reached.
    await require("./services/ocr").resume();

    state.ready = true;
    logger.info({ ms: Date.now() - state.startedAt }, "boot complete");
}

async function startWeb()
{
    const app = express();
    const server = http.createServer(app);

    // nginx on this server terminates TLS and proxies over loopback. Trust only that hop, so
    // req.ip and req.secure come from its X-Forwarded-For and X-Forwarded-Proto. Without this the
    // Secure session cookie is never set in production and every login loops.
    app.set("trust proxy", env.isProd ? "loopback" : false);
    app.set("view engine", "ejs");
    app.set("views", path.join(__dirname, "views"));
    app.set("layout", "layouts/app");
    app.use(expressLayouts);

    app.use(helmet({ contentSecurityPolicy: false }));   // inline page scripts; CSP tightened later
    app.use(express.static(path.join(__dirname, "public"), { maxAge: env.isProd ? "7d" : 0 }));
    app.use(express.urlencoded({ extended: false, limit: "2mb" }));
    app.use(express.json({ limit: "2mb" }));

    const { requestId, notFound, errorHandler } = require("./middleware/errors");
    app.use(requestId);
    app.get("/health", (req, res) =>
    {
        const build = require("./config/build");
        if (state.ready)
        {
            return res.json(
            {
                ok: true,
                version: build.version,
                commit: build.shortCommit,
                booted_at: build.bootedAt.toISOString(),
                host: os.hostname(),
                pid: process.pid
            });
        }
        res.status(503).json(
        {
            ok: false,
            state: state.error ? "boot failed" : "starting",
            error: state.error ? (env.isProd ? state.error.split("\n")[0] : state.error) : null,
            uptime_ms: Date.now() - state.startedAt
        });
    });
    app.use((req, res, next) =>
    {
        if (state.ready) { return next(); }
        res.set("retry-after", "5");
        res.status(503).type("html").send("<!doctype html><meta charset='utf-8'><title>Starting</title><p style='font-family:system-ui;margin:2rem'>" + (state.error ? "The site could not start. See /health for the reason." : "The site is starting; try again in a few seconds.") + "</p>");
    });

    app.use((req, res, next) => state.session(req, res, next));     // made by boot(), once the database answers
    // Event log request rows (middleware/eventLog.js), right after the session so the start row knows the user.
    app.use(require("./middleware/eventLog").web());
    app.use(require("./middleware/flash"));
    app.use(require("./middleware/csrf"));
    const auth = require("./middleware/auth");
    app.use(auth.loadUser);
    app.use(auth.mustSetPassword);
    app.use((req, res, next) =>
    {
        // Resolved at render time. req.path is router-relative by render time, so resolve against the full URL path.
        Object.defineProperty(res.locals, "nav", { enumerable: true, configurable: true, get: () => menu.resolve(req.originalUrl.split("?")[0], req.user) });
        res.locals.appVersion = pkg.version;
        res.locals.build = require("./config/build");
        // Cache buster for our own css/js: changes with every build (commit, else boot time).
        res.locals.assetV = res.locals.build.shortCommit !== "unknown" ? res.locals.build.shortCommit : String(res.locals.build.bootedAt.getTime());
        res.locals.title = res.locals.title || "";
        res.locals.fmt = require("./services/format");
        res.locals.icon = require("./config/icons");
        res.locals.appUrl = env.appUrl;
        res.locals.now = Math.floor(Date.now() / 1000);
        res.locals.isSuper = !!(req.user && req.user.is_superadmin);
        settings.ensureFresh().then(() => next()).catch(next);
    });

    app.use(require("./routes"));

    app.use(notFound);
    app.use(errorHandler);

    await new Promise((resolve, reject) =>
    {
        server.once("error", reject);
        server.listen(env.port, env.host, resolve);
    });
    logger.info({ host: env.host, port: env.port, url: env.appUrl }, "web listening");
    return server;
}

async function main()
{
    await startWeb();
    while (!state.ready)
    {
        try
        {
            await boot();
        }
        catch (err)
        {
            state.error = err.message;
            logger.fatal({ err: err }, "boot failed");
            // Stay up so /health and the 503 page report the failure instead of a launcher timeout,
            // and try again: PostgreSQL may only be slow to start. Every boot step is safe to repeat.
            await new Promise((resolve) => setTimeout(resolve, BOOT_RETRY_MS));
        }
    }
}

main().catch((err) =>
{
    logger.fatal({ err: err }, "fatal");
    process.exit(1);
});
