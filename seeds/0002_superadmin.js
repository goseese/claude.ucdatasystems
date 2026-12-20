// First superuser from SEED_SUPERADMIN_* in .env. With no password given a random one is printed
// once. The account is confined to setting a new password on first login (must_set_password).
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const env = require("../config/env");
const { knex, T, nowEpoch } = require("../db/knex");

async function run(log)
{
    if (!env.seed.superadminEmail)
    {
        if (log) { log.info({}, "SEED_SUPERADMIN_EMAIL not set, skipping superuser"); }
        return;
    }
    const existing = await knex(T("users")).where({ email: env.seed.superadminEmail }).whereNull("delete_epoch").first();
    if (existing) { return; }

    const fixed = env.seed.superadminPassword;
    const password = fixed || crypto.randomBytes(12).toString("base64url");
    await knex(T("users")).insert(
    {
        email: env.seed.superadminEmail,
        display_name: env.seed.superadminName || null,
        password_hash: await bcrypt.hash(password, 12),
        is_superadmin: true,
        must_set_password: true,
        password_changed_epoch: nowEpoch(),
        created_epoch: nowEpoch()
    });
    console.log("");
    console.log("==========================================================");
    console.log("  Superuser created: " + env.seed.superadminEmail);
    console.log("  One time password: " + (fixed ? "(from SEED_SUPERADMIN_PASSWORD)" : password));
    console.log("  You will be asked to set a new password at first login.");
    console.log("==========================================================");
    console.log("");
    if (log) { log.info({ email: env.seed.superadminEmail, fixedPassword: !!fixed }, "superuser created"); }
}

module.exports = { run };
