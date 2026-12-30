// Login, logout, forgot password and reset links (from BitWit routes/auth.js; users sign in with
// their email address). Routes validate, call services and render; no SQL here.
const express = require("express");
const { body, validationResult } = require("express-validator");
const settings = require("../config/settings");
const users = require("../db/repos/users");
const passwords = require("../services/passwords");
const tokens = require("../services/tokens");
const activity = require("../services/activity");
const { nowEpoch } = require("../db/knex");

const router = express.Router();
const AUTH = { layout: "layouts/auth" };
// Administration > Users can put a user offline (users.disabled_epoch). Said only after a correct
// password or inside a pending sign in, so it tells nobody who does not hold the password.
const OFFLINE_MESSAGE = "This account is turned off. Contact your administrator.";

function startSession(req, user, opts)
{
    return new Promise((resolve, reject) =>
    {
        req.session.regenerate((err) =>
        {
            if (err) { return reject(err); }
            req.session.userId = user.id;
            req.session.loginEpoch = nowEpoch();
            req.session.mustSetPassword = !!(opts && opts.mustSetPassword);
            resolve();
        });
    });
}

function renderLogin(req, res, status, login, error)
{
    res.status(status).render("auth/login", Object.assign({ title: "Sign in", values: { login: login || "" }, error: error }, AUTH));
}

function actorOf(user)
{
    return { actor_type: "user", actor_id: user.id, actor_name: user.email };
}

// Starts the session exactly as every password login does. returnTo is read by the caller before
// this runs: regenerate() destroys the session and creates an empty one
// (express-session/session/store.js), so anything read from it afterwards is gone.
async function finishLogin(req, res, user, returnTo, detail)
{
    await startSession(req, user, { mustSetPassword: !!user.must_set_password });
    await users.update(user.id, { last_login_epoch: nowEpoch() });
    req.user = user;
    await activity.log(req, "login", detail ? { detail: detail } : {});
    res.redirect(user.must_set_password ? "/profile/password" : (returnTo || "/"));
}

router.get("/login", (req, res) =>
{
    if (req.user) { return res.redirect("/"); }
    res.render("auth/login", Object.assign({ title: "Sign in", values: {}, error: null }, AUTH));
});

router.post("/login",
    body("login").trim().isLength({ min: 1, max: 254 }),
    body("password").isLength({ min: 1, max: 200 }),
    async (req, res, next) =>
    {
        try
        {
            const login = (req.body.login || "").trim().toLowerCase();
            const fail = async (why) =>
            {
                await activity.log(req, "login_failed", { actor_type: "anonymous", actor_name: login.slice(0, 80), outcome: "denied", detail: why });
                res.status(401).render("auth/login", Object.assign({ title: "Sign in", values: { login: req.body.login }, error: "Email or password is incorrect." }, AUTH));
            };
            if (!validationResult(req).isEmpty()) { return fail("validation"); }
            if (await activity.loginLocked(login, req.ip))
            {
                return res.status(429).render("auth/login", Object.assign({ title: "Sign in", values: { login: req.body.login }, error: "Too many failed attempts. Try again in " + settings.get("LOGIN_WINDOW_MINUTES", 15) + " minutes." }, AUTH));
            }
            const user = await users.findByLogin(login);
            if (!user || !(await passwords.verify(req.body.password, user.password_hash))) { return fail("bad credentials"); }
            if (user.disabled_epoch)
            {
                await activity.log(req, "login_refused", Object.assign(actorOf(user), { outcome: "denied", detail: "user offline" }));
                return renderLogin(req, res, 403, req.body.login, OFFLINE_MESSAGE);
            }

            const returnTo = req.session.returnTo || null;
            await finishLogin(req, res, user, returnTo, null);
        }
        catch (err) { next(err); }
    });

router.post("/logout", (req, res) =>
{
    activity.log(req, "logout");
    req.session.destroy(() => res.redirect("/login"));
});

router.get("/forgot-password", (req, res) =>
{
    res.render("auth/forgot", Object.assign({ title: "Reset password", sent: false }, AUTH));
});

// Enumeration safe: the page says the same thing whether or not the address exists.
router.post("/forgot-password", body("login").trim().isLength({ min: 1, max: 254 }), async (req, res, next) =>
{
    try
    {
        const login = (req.body.login || "").trim().toLowerCase();
        const user = login ? await users.findByLogin(login) : null;
        // A user who is turned off gets no link; the page says the same as always.
        if (user && !user.disabled_epoch)
        {
            await require("../services/resetLink").send(user);
        }
        await activity.log(req, "password_reset_requested", Object.assign({ actor_name: login.slice(0, 80) }, user && user.disabled_epoch ? { outcome: "denied", detail: "user offline, not sent" } : {}));
        res.render("auth/forgot", Object.assign({ title: "Reset password", sent: true }, AUTH));
    }
    catch (err) { next(err); }
});

// Dead reset link: a friendly page that never says why, and the reason in the activity log.
async function resetLinkDead(req, res, row, why)
{
    const reason = why || (row ? "account deleted" : await tokens.deadReason("password_reset", req.params.token));
    await activity.log(req, "password_reset_link_invalid",
    {
        actor_name: row ? "user " + row.subject_id : null, outcome: "denied", detail: reason
    });
    res.status(410).render("auth/link-dead", Object.assign({ title: "This reset link has expired", kind: "reset" }, AUTH));
}

// A signed in visitor never gets the confirm button; the token is left untouched so the link
// still works after signing out.
function resetWhileSignedIn(req, res)
{
    res.render("auth/reset-signed-in", Object.assign({ title: "You are already signed in", email: req.user.email }, AUTH));
}

// Opening a reset link changes nothing: mail scanners follow links, so the token is only
// consumed by the confirm button's POST (DECISIONS.md, reset links).
router.get("/reset/:token", async (req, res, next) =>
{
    try
    {
        if (req.user) { return resetWhileSignedIn(req, res); }
        const row = await tokens.peek("password_reset", req.params.token);
        const user = row ? await users.findById(row.subject_id) : null;
        if (!user || user.delete_epoch !== null) { return resetLinkDead(req, res, row); }
        if (user.disabled_epoch) { return resetLinkDead(req, res, row, "user offline"); }
        res.render("auth/reset-confirm", Object.assign({ title: "Reset password", token: req.params.token, user: { email: user.email, isNew: !user.password_hash } }, AUTH));
    }
    catch (err) { next(err); }
});

// The confirm button logs the user in confined to the set password page (architecture 4.2).
router.post("/reset/:token", async (req, res, next) =>
{
    try
    {
        if (req.user) { return resetWhileSignedIn(req, res); }
        const row = await tokens.consume("password_reset", req.params.token);
        const user = row ? await users.findById(row.subject_id) : null;
        if (!user || user.delete_epoch !== null) { return resetLinkDead(req, res, row); }
        if (user.disabled_epoch) { return resetLinkDead(req, res, row, "user offline"); }
        await startSession(req, user, { mustSetPassword: true });
        await users.update(user.id, { last_login_epoch: nowEpoch() });
        req.user = user;
        await activity.log(req, "login_via_reset_link");
        req.flash("info", "Set a new password to continue.");
        res.redirect("/profile/password");
    }
    catch (err) { next(err); }
});

module.exports = router;
