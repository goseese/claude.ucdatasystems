// Your own account: name and password. A link login (invite or reset) and the seeded first login
// are confined to the password page until a password is set (middleware/auth.js mustSetPassword).
const express = require("express");
const { requireLogin } = require("../middleware/auth");
const users = require("../db/repos/users");
const passwords = require("../services/passwords");
const activity = require("../services/activity");
const { nowEpoch } = require("../db/knex");

const router = express.Router();
router.use(requireLogin);

router.get("/", (req, res) =>
{
    res.render("profile/index", { title: "Your account" });
});

router.post("/", async (req, res, next) =>
{
    try
    {
        const name = String(req.body.display_name || "").trim().slice(0, 80);
        await users.update(req.user.id, { display_name: name || null });
        req.flash("success", "Saved.");
        res.redirect("/profile");
    }
    catch (err) { next(err); }
});

function confinedOf(req)
{
    return !!(req.session.mustSetPassword || req.user.must_set_password);
}

router.get("/password", (req, res) =>
{
    const confined = confinedOf(req);
    res.render("profile/password", { title: confined ? "Choose your password" : "Change password", layout: confined ? "layouts/auth" : "layouts/app", confined: confined, errors: {}, policy: passwords.describe() });
});

router.post("/password", async (req, res, next) =>
{
    try
    {
        const confined = confinedOf(req);
        const errors = {};
        // A link login (or the seeded first login) needs no current password: it is confined anyway.
        if (!confined && !(await passwords.verify(req.body.current || "", req.user.password_hash))) { errors.current = "Current password is incorrect."; }
        const pw = passwords.check(req.body.password);
        if (pw) { errors.password = pw; }
        if (req.body.password !== req.body.password2) { errors.password2 = "Passwords do not match."; }
        if (Object.keys(errors).length > 0)
        {
            return res.status(422).render("profile/password", { title: confined ? "Choose your password" : "Change password", layout: confined ? "layouts/auth" : "layouts/app", confined: confined, errors: errors, policy: passwords.describe() });
        }
        const now = nowEpoch();
        await users.update(req.user.id, { password_hash: await passwords.hash(req.body.password), password_changed_epoch: now, must_set_password: false });
        // Other sessions die on their next request (loginEpoch < password_changed_epoch); this one is refreshed.
        req.session.loginEpoch = now + 1;
        req.session.mustSetPassword = false;
        await activity.log(req, "password_changed");
        req.flash("success", "Password saved.");
        res.redirect("/");
    }
    catch (err) { next(err); }
});

module.exports = router;
