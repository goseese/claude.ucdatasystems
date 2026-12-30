// Administration (superusers only): Users, Usage and cost, Models, Settings, Email log.
// Users and Settings follow BitWit's routes/admin.js.
const express = require("express");
const { notFoundError } = require("../middleware/errors");
const { knex, T, nowEpoch, isUniqueViolation } = require("../db/knex");
const { requireSuperadmin } = require("../middleware/auth");
const settings = require("../config/settings");
const activity = require("../services/activity");
const users = require("../db/repos/users");
const { audit } = require("../services/audit");
const claude = require("../services/claude");
const chats = require("../services/chats");

const router = express.Router();

router.param("uid", require("../middleware/ids").uidParam);
router.use(requireSuperadmin);

router.get("/", (req, res) => res.redirect("/admin/users"));

const str = (v) => (typeof v === "string" ? v.trim() : "");
const actor = (req) => ({ actorType: "user", actorId: req.user.id, actorName: req.user.email });

// ---------------------------------------------------------------- Settings

const GROUPS = [["general", "General"], ["claude", "Claude"], ["email", "Email"]];

const SECTIONS =
{
    general:
    [
        ["Site", ["SITE_NAME", "USERS_CREATE_PROJECTS", "MAX_UPLOAD_MB", "SITE_TIMEZONE", "ADMIN_NOTIFY_EMAILS"]],
        ["Sign in and sessions", ["SESSION_HOURS", "LOGIN_MAX_FAILURES", "LOGIN_WINDOW_MINUTES"]],
        ["Passwords and links", ["PW_MIN_LENGTH", "PW_REQUIRE_UPPER", "PW_REQUIRE_LOWER", "PW_REQUIRE_DIGIT", "PW_REQUIRE_SYMBOL", "RESET_LINK_MINUTES", "ADMIN_LINK_HOURS"]]
    ],
    claude:
    [
        ["Connection", ["ANTHROPIC_API_KEY"]],
        ["Spending limits", ["CHAT_LIMIT_USD", "MONTHLY_CAP_USD"]],
        ["Chats", ["BASE_PROMPT", "MAX_OUTPUT_TOKENS"]],
        ["Project files", ["CONTEXT_BUDGET_TOKENS", "CACHE_LONG"]],
        ["Web links", ["WEB_FETCH", "WEB_FETCH_MAX_USES", "WEB_FETCH_MAX_TOKENS"]]
    ],
    email: []
};
// Shown elsewhere: the default model is picked on the Models page.
const HIDDEN_KEYS = new Set(["DEFAULT_MODEL"]);

function settingsSections(group, rows)
{
    const left = new Map(rows.map((s) => [s.key, s]));
    const out = [];
    for (const [title, keys] of SECTIONS[group] || [])
    {
        const list = keys.filter((k) => left.has(k)).map((k) => left.get(k));
        keys.forEach((k) => left.delete(k));
        if (list.length) { out.push({ title: title, rows: list }); }
    }
    if (left.size) { out.push({ title: out.length ? "Other" : null, rows: Array.from(left.values()) }); }
    return out;
}

async function settingsPage(req, res, next)
{
    try
    {
        const group = GROUPS.some((g) => g[0] === req.params.group) ? req.params.group : "general";
        await settings.reload();
        const all = settings.all().map((s) => Object.assign({}, s, { shown: s.kind === "secret" ? "" : (s.value === null || s.value === undefined ? "" : s.value), isSet: s.value !== null && s.value !== undefined && s.value !== "" }));
        const mail = require("../services/mail");
        const mailDrivers = Object.values(mail.drivers).map((d) => ({ name: d.name, label: d.label, keys: (d.settings || []).map((x) => x.key), configured: d.configured() }));
        const driverKeys = new Set(mailDrivers.flatMap((d) => d.keys));
        const shownAbove = new Set(["MAIL_DRIVER"].concat(require("../services/mail/senders").settingKeys()));
        const rows = all.filter((s) => s.group === group && !HIDDEN_KEYS.has(s.key) && !driverKeys.has(s.key) && !shownAbove.has(s.key));
        res.render("admin/settings",
        {
            title: "Settings", group: group, tabs: GROUPS.map((g) => ({ label: g[1], path: "/admin/settings" + (g[0] === "general" ? "" : "/" + g[0]), active: g[0] === group })),
            sections: settingsSections(group, rows), byKey: Object.fromEntries(all.map((s) => [s.key, s])),
            senderKeys: require("../services/mail/senders").settingKeys(),
            mailDrivers: mailDrivers, mailChosen: mail.chosen().name, mailActive: mail.active().name, mailFrom: mail.fromAddress(),
            claudeConnected: claude.configured()
        });
    }
    catch (err) { next(err); }
}
router.get("/settings", settingsPage);
router.get("/settings/:group", settingsPage);

// Test send from the Email tab: goes through the normal path so the outcome lands in the log too.
router.post("/settings/email/test", async (req, res, next) =>
{
    try
    {
        const mail = require("../services/mail");
        const r = await mail.send({ kind: "test", to: req.user.email, recipientType: "user", recipientId: req.user.id, subject: settings.siteName() + " test email via " + mail.active().name, text: "Email delivery from " + settings.siteName() + " works (driver " + mail.active().name + ", from " + mail.fromAddress() + ").\n" });
        await activity.log(req, "test_email", { outcome: r.ok ? "ok" : "failed", detail: r.reason || mail.active().name });
        req.flash(r.ok ? "success" : "danger", r.ok ? "Test email sent to " + req.user.email + " via " + mail.active().name + "." : "Send failed: " + r.reason);
        res.redirect("/admin/settings/email");
    }
    catch (err) { next(err); }
});

// What a check for new models did, as a message for the page.
function syncFlash(req, result, start)
{
    const count = (list) => list.length + " model" + (list.length === 1 ? "" : "s");
    const names = (list) => list.map((m) => m.display_name).join(", ");
    const parts = [start || (result.added.length ? "" : "No new models."),
        result.added.length ? "Added, hidden for now: " + names(result.added) + "." : "",
        result.priced.length ? "Prices filled in for " + count(result.priced) + ". Tick Shown and Save on the Models page for the ones people can use." : "",
        result.priceError ? "The prices could not be read from Anthropic's website. Try again later, or type them in." : "",
        !result.priceError && result.unpriced.length ? "No clear price was found for " + names(result.unpriced) + ". Type the prices in." : ""];
    req.flash(result.unpriced.length ? "warning" : "success", parts.filter(Boolean).join(" "));
}

// Checks the API key by listing models, and adds any new ones (hidden) to the Models page.
router.post("/settings/claude/test", async (req, res, next) =>
{
    try
    {
        try
        {
            syncFlash(req, await claude.syncModels(), "Connected to Claude.");
        }
        catch (err)
        {
            req.flash("danger", "Could not connect: " + String(err.message || err).slice(0, 300));
        }
        res.redirect("/admin/settings/claude");
    }
    catch (err) { next(err); }
});

router.post("/settings/:key", async (req, res, next) =>
{
    try
    {
        const entry = settings.all().find((s) => s.key === req.params.key);
        if (!entry || !GROUPS.some((g) => g[0] === entry.group)) { return next(notFoundError()); }
        const back = "/admin/settings" + (entry.group === "general" ? "" : "/" + entry.group);
        let value = typeof req.body.value === "string" ? req.body.value : "";
        if (entry.kind === "bool") { value = req.body.value ? "1" : "0"; }
        else if (value.trim() === "")
        {
            // A blank secret keeps the stored one unless Clear was ticked; any other blank clears.
            if (entry.kind === "secret" && req.body.clear !== "1") { req.flash("info", entry.key + " was left as it is."); return res.redirect(back); }
            value = null;
        }
        else if (entry.kind === "int")
        {
            const n = Number(value);
            if (!Number.isInteger(n) || (entry.min !== null && n < entry.min) || (entry.max !== null && n > entry.max))
            {
                req.flash("danger", entry.key + " must be a whole number between " + entry.min + " and " + entry.max + ".");
                return res.redirect(back);
            }
            value = String(n);
        }
        else if (entry.kind !== "text") { value = value.trim(); }
        if (entry.key === "MAIL_DRIVER" && !require("../services/mail").drivers[value]) { return next(notFoundError()); }
        try { await settings.set(entry.key, value, req.user.id); }
        catch (err) { req.flash("danger", err.message); return res.redirect(back); }
        // The value itself is never logged: it may be a secret.
        await activity.log(req, "setting_changed", { detail: entry.key });
        req.flash("success", entry.key + " saved." + (entry.needsRestart ? " It takes effect after a restart." : ""));
        res.redirect(back);
    }
    catch (err) { next(err); }
});

// ---------------------------------------------------------------- Users

const USER_PAGE = 25;
const USER_SORTS = { email: "u.email", name: "u.display_name", login: "u.last_login_epoch", activity: "last_activity_epoch", status: "(u.disabled_epoch is not null)" };

router.get("/users", async (req, res, next) =>
{
    try
    {
        const f =
        {
            q: str(req.query.q).slice(0, 80),
            sort: Object.prototype.hasOwnProperty.call(USER_SORTS, req.query.sort) ? req.query.sort : "email",
            dir: req.query.dir === "desc" ? "desc" : "asc",
            page: /^\d{1,6}$/.test(str(req.query.page)) ? Math.max(1, Number(req.query.page)) : 1
        };
        const base = () =>
        {
            const b = knex(T("users") + " as u").whereNull("u.delete_epoch");
            if (f.q)
            {
                const like = "%" + f.q.replace(/[\\%_]/g, "\\$&") + "%";
                b.where(function () { this.where("u.display_name", "ilike", like).orWhere("u.email", "ilike", like); });
            }
            return b;
        };
        const total = Number((await base().count({ n: "*" }).first()).n);
        const pages = Math.max(1, Math.ceil(total / USER_PAGE));
        if (f.page > pages) { f.page = pages; }
        const rows = await base()
            .select("u.id", "u.uid", "u.display_name", "u.email", "u.is_superadmin", "u.last_login_epoch", "u.disabled_epoch", "u.password_hash")
            .select(knex.raw("(select coalesce(sum(c.total_cost), 0) from chats c where c.owner_id = u.id) as cost"))
            // Newest request in the event log, whose time is in milliseconds.
            .select(knex.raw("(select max(e.time) / 1000 from event_log e where e.user_id = u.id and e.event = 'request') as last_activity_epoch"))
            .orderByRaw(USER_SORTS[f.sort] + " " + f.dir + " nulls last").orderBy("u.email").limit(USER_PAGE).offset((f.page - 1) * USER_PAGE);
        const link = (extra) =>
        {
            const p = new URLSearchParams();
            const v = Object.assign({}, f, extra || {});
            if (v.q) { p.set("q", v.q); }
            if (v.sort !== "email") { p.set("sort", v.sort); }
            if (v.dir !== "asc") { p.set("dir", v.dir); }
            if (v.page > 1) { p.set("page", String(v.page)); }
            const s = p.toString();
            return "/admin/users" + (s ? "?" + s : "");
        };
        const newUser = req.session.newUser || null;
        delete req.session.newUser;
        res.render("admin/users",
        {
            title: "Users", newUser: newUser, linkHours: Number(settings.get("ADMIN_LINK_HOURS", 168)),
            rows: rows.map((r) => ({ uid: String(r.uid).toLowerCase(), name: r.display_name, email: r.email, isSuper: r.is_superadmin, lastLogin: r.last_login_epoch, lastActivity: r.last_activity_epoch, off: !!r.disabled_epoch, invited: !r.password_hash, cost: Number(r.cost) })),
            f: f, total: total, pages: pages, link: link,
            sortLink: (key) => link({ sort: key, dir: f.sort === key && f.dir === "asc" ? "desc" : "asc", page: 1 })
        });
    }
    catch (err) { next(err); }
});

const userPage = (user) => "/admin/users/" + String(user.uid).toLowerCase();

async function liveUser(req)
{
    const user = await users.findByUid(req.params.uid);
    return user && user.delete_epoch === null ? user : null;
}

// Makes an invite or set password link, emails it, and keeps it in this superuser's session so
// the user's page shows it once with a Copy button. It is never stored in the database.
async function makeLink(req, user, invite)
{
    const r = await require("../services/resetLink").adminLink(user, req.user, invite);
    req.session.adminLink = { uid: String(user.uid), url: r.url, hours: r.hours, invite: !!invite, emailed: !!(r.sent && r.sent.ok) && require("../services/mail").active().name !== "none", reason: r.sent && !r.sent.ok ? String(r.sent.reason || "").slice(0, 200) : null };
    return r;
}

router.get("/users/:uid", async (req, res, next) =>
{
    try
    {
        const user = await liveUser(req);
        if (!user) { return next(notFoundError()); }
        const shown = req.session.adminLink && req.session.adminLink.uid === String(user.uid) ? req.session.adminLink : null;
        delete req.session.adminLink;
        const spend = await knex(T("chats")).where({ owner_id: user.id }).sum({ n: "total_cost" }).count({ c: "*" }).first();
        res.render("admin/user",
        {
            title: user.display_name || user.email,
            u: { uid: String(user.uid).toLowerCase(), name: user.display_name || "", email: user.email, isSuper: user.is_superadmin, off: !!user.disabled_epoch, invited: !user.password_hash, lastLogin: user.last_login_epoch, created: user.created_epoch, isMe: user.id === req.user.id },
            adminLink: shown, linkHours: Number(settings.get("ADMIN_LINK_HOURS", 168)),
            spend: { cost: Number(spend.n || 0), chats: Number(spend.c || 0) }
        });
    }
    catch (err) { next(err); }
});

// Add user: creates the account with no password and sends the invite link (also shown to copy).
router.post("/users", async (req, res, next) =>
{
    try
    {
        const values = { display_name: str(req.body.display_name).slice(0, 80), email: str(req.body.email).toLowerCase(), superadmin: req.body.is_superadmin === "1" };
        const refuse = (msg) =>
        {
            req.session.newUser = values;
            req.flash("danger", msg);
            return res.redirect("/admin/users");
        };
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email) || values.email.length > 254) { return refuse("Enter a valid email address."); }
        if (await users.findByLogin(values.email)) { return refuse("A user with " + values.email + " already exists."); }
        const now = nowEpoch();
        let userId;
        try
        {
            userId = await knex.transaction(async (trx) =>
            {
                const id = await users.insert({ email: values.email, display_name: values.display_name || null, is_superadmin: values.superadmin, created_epoch: now, created_by: req.user.id }, trx);
                const row = await trx(T("users")).where({ id: id }).first();
                await audit(trx, Object.assign({ entityType: "user", entityUid: row.uid, entityName: row.email, field: "created", newValue: "invited" + (values.superadmin ? ", superuser" : "") }, actor(req)));
                return id;
            });
        }
        catch (err)
        {
            if (isUniqueViolation(err)) { return refuse("A user with that email was just added."); }
            throw err;
        }
        const user = await users.findById(userId);
        const made = await makeLink(req, user, true);
        await activity.log(req, "user_created", { entity_type: "user", entity_uid: user.uid, outcome: made.sent && !made.sent.ok ? "failed" : "ok", detail: user.email + (made.sent && made.sent.ok ? ", invite emailed" : ", invite email not sent") });
        req.flash("success", user.email + " added.");
        res.redirect(userPage(user));
    }
    catch (err) { next(err); }
});

router.post("/users/:uid", async (req, res, next) =>
{
    try
    {
        const user = await liveUser(req);
        if (!user) { return next(notFoundError()); }
        const wantSuper = req.body.is_superadmin === "1";
        if (user.id === req.user.id && !wantSuper) { req.flash("danger", "You cannot remove your own superuser role."); return res.redirect(userPage(user)); }
        await knex.transaction(async (trx) =>
        {
            await users.update(user.id, { display_name: str(req.body.display_name).slice(0, 80) || null, is_superadmin: wantSuper }, trx);
            if (wantSuper !== !!user.is_superadmin)
            {
                await audit(trx, Object.assign({ entityType: "user", entityUid: user.uid, entityName: user.email, field: "role", oldValue: user.is_superadmin ? "superuser" : "user", newValue: wantSuper ? "superuser" : "user" }, actor(req)));
            }
        });
        req.flash("success", "Saved.");
        res.redirect(userPage(user));
    }
    catch (err) { next(err); }
});

// Invite again (no password yet) or send a reset link: a new link replaces any older one, is
// emailed, and is shown on the user's page to copy and text.
router.post("/users/:uid/reset-link", async (req, res, next) =>
{
    try
    {
        const user = await liveUser(req);
        if (!user) { return next(notFoundError()); }
        if (user.disabled_epoch) { req.flash("danger", user.email + " is turned off. Turn them on before sending a link."); return res.redirect(userPage(user)); }
        const r = await makeLink(req, user, !user.password_hash);
        await activity.log(req, "password_link_made", { entity_type: "user", entity_uid: user.uid, outcome: r.sent && !r.sent.ok ? "failed" : "ok", detail: user.email + (r.sent && r.sent.ok ? ", emailed" : ", email not sent: " + String((r.sent && r.sent.reason) || "").slice(0, 200)) });
        res.redirect(userPage(user));
    }
    catch (err) { next(err); }
});

// Turn a user off or on (users.disabled_epoch). Off stops signing in and ends open sessions.
router.post("/users/:uid/offline", async (req, res, next) =>
{
    try
    {
        const user = await liveUser(req);
        if (!user) { return next(notFoundError()); }
        const action = req.body.action;
        if (action !== "offline" && action !== "online") { return res.redirect(userPage(user)); }
        if (action === "offline" && user.id === req.user.id) { req.flash("danger", "You cannot turn yourself off."); return res.redirect(userPage(user)); }
        const isOff = !!user.disabled_epoch;
        if ((action === "offline") === isOff) { return res.redirect(userPage(user)); }
        const patch = action === "offline" ? { disabled_epoch: nowEpoch(), disabled_by: req.user.id } : { disabled_epoch: null, disabled_by: null };
        await knex.transaction(async (trx) =>
        {
            await users.update(user.id, patch, trx);
            await audit(trx, Object.assign({ entityType: "user", entityUid: user.uid, entityName: user.email, field: "status", oldValue: isOff ? "off" : "on", newValue: action === "offline" ? "off" : "on" }, actor(req)));
        });
        await activity.log(req, "user_" + action, { entity_type: "user", entity_uid: user.uid, detail: user.email });
        req.flash("success", user.email + (action === "offline" ? " is turned off and cannot sign in." : " can sign in again."));
        res.redirect(userPage(user));
    }
    catch (err) { next(err); }
});

// ---------------------------------------------------------------- Models

router.get("/models", async (req, res, next) =>
{
    try
    {
        const rows = await knex(T("model_prices")).orderBy("hidden").orderBy("sort_order").orderBy("display_name");
        res.render("admin/models", { title: "Models", rows: rows, defaultModel: settings.get("DEFAULT_MODEL", ""), connected: claude.configured() });
    }
    catch (err) { next(err); }
});

router.post("/models/sync", async (req, res, next) =>
{
    try
    {
        try
        {
            syncFlash(req, await claude.syncModels());
        }
        catch (err) { req.flash("danger", "Could not list models: " + String(err.message || err).slice(0, 300)); }
        res.redirect("/admin/models");
    }
    catch (err) { next(err); }
});

router.post("/models/default", async (req, res, next) =>
{
    try
    {
        const m = await knex(T("model_prices")).where({ model_id: str(req.body.model), hidden: false }).first();
        if (!m) { req.flash("danger", "Pick a model that is shown."); return res.redirect("/admin/models"); }
        await settings.set("DEFAULT_MODEL", m.model_id, req.user.id);
        await activity.log(req, "setting_changed", { detail: "DEFAULT_MODEL " + m.model_id });
        req.flash("success", m.display_name + " is the model new chats start with.");
        res.redirect("/admin/models");
    }
    catch (err) { next(err); }
});

router.post("/models/save", async (req, res, next) =>
{
    try
    {
        const id = str(req.body.model);
        const m = await knex(T("model_prices")).where({ model_id: id }).first();
        if (!m) { return next(notFoundError()); }
        const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n < 100000 ? n : null; };
        const patch = { display_name: str(req.body.display_name).slice(0, 120) || m.display_name, input_usd: num(req.body.input_usd), output_usd: num(req.body.output_usd), cache_write_usd: num(req.body.cache_write_usd), cache_read_usd: num(req.body.cache_read_usd), hidden: req.body.shown !== "1", updated_epoch: nowEpoch() };
        if ([patch.input_usd, patch.output_usd, patch.cache_write_usd, patch.cache_read_usd].includes(null)) { req.flash("danger", "Prices must be numbers (US dollars per million tokens)."); return res.redirect("/admin/models"); }
        if (!patch.hidden && patch.input_usd === 0 && patch.output_usd === 0) { req.flash("danger", "Set the prices before showing " + m.display_name + ", or its chats would count as free."); return res.redirect("/admin/models"); }
        if (patch.hidden && settings.get("DEFAULT_MODEL", "") === id) { req.flash("danger", m.display_name + " is the default model. Pick another default before hiding it."); return res.redirect("/admin/models"); }
        await knex(T("model_prices")).where({ model_id: id }).update(patch);
        await activity.log(req, "model_changed", { detail: id });
        req.flash("success", patch.display_name + " saved.");
        res.redirect("/admin/models");
    }
    catch (err) { next(err); }
});

// ---------------------------------------------------------------- Usage and cost

const RANGES = { "7d": 7, "30d": 30, "90d": 90, "365d": 365 };

router.get("/usage", async (req, res, next) =>
{
    try
    {
        const range = RANGES[req.query.range] ? req.query.range : "30d";
        const since = nowEpoch() - RANGES[range] * 86400;
        const base = () => knex(T("messages") + " as m").join(T("chats") + " as c", "c.id", "m.chat_id").where("m.role", "assistant").where("m.created_epoch", ">=", since);
        const sums = (q) => q.sum({ cost: "m.cost_usd" }).sum({ input: "m.input_tokens" }).sum({ output: "m.output_tokens" }).sum({ cache_read: "m.cache_read_tokens" }).sum({ cache_write: "m.cache_write_tokens" }).count({ replies: "*" });
        const total = await sums(base()).first();
        const byUser = await sums(base().join(T("users") + " as u", "u.id", "c.owner_id").groupBy("u.id", "u.uid", "u.email", "u.display_name").select("u.uid", "u.email", "u.display_name")).orderBy("cost", "desc").limit(100);
        const byProject = await sums(base().leftJoin(T("projects") + " as p", "p.id", "c.project_id").groupBy("p.id", "p.uid", "p.name").select("p.uid", "p.name")).orderBy("cost", "desc").limit(100);
        const byModel = await sums(base().groupBy("m.model").select("m.model")).orderBy("cost", "desc");
        const byChat = await sums(base().join(T("users") + " as u", "u.id", "c.owner_id").groupBy("c.id", "c.uid", "c.title", "c.total_cost", "c.limit_usd", "c.delete_epoch", "u.email").select("c.uid", "c.title", "c.total_cost", "c.limit_usd", "c.delete_epoch", "u.email")).orderBy("cost", "desc").limit(50);
        const siteLimit = Number(settings.get("CHAT_LIMIT_USD", 20));
        const atLimit = await knex(T("chats") + " as c").join(T("users") + " as u", "u.id", "c.owner_id").whereNull("c.delete_epoch")
            .whereRaw("c.total_cost >= coalesce(c.limit_usd, ?)", [siteLimit]).select("c.uid", "c.title", "c.total_cost", "c.limit_usd", "u.email").orderBy("c.updated_epoch", "desc").limit(50);
        const cap = Number(settings.get("MONTHLY_CAP_USD", 0) || 0);
        res.render("admin/usage", { title: "Usage and cost", range: range, ranges: Object.keys(RANGES), total: total, byUser: byUser, byProject: byProject, byModel: byModel, byChat: byChat, atLimit: atLimit, siteLimit: siteLimit, month: { spent: await chats.monthSpend(), cap: cap } });
    }
    catch (err) { next(err); }
});

// ---------------------------------------------------------------- Email log

router.get("/email-log", async (req, res, next) =>
{
    try
    {
        const rows = await knex(T("notifications")).select("id", "epoch", "kind", "address", "outcome", "reason", "provider", "subject", "sender").orderBy("id", "desc").limit(200);
        res.render("admin/email-log", { title: "Email log", rows: rows });
    }
    catch (err) { next(err); }
});

module.exports = router;
