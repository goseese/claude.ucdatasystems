const session = require("express-session");
const { ConnectSessionKnexStore } = require("connect-session-knex");
const env = require("../config/env");
const settings = require("../config/settings");
const { knex, T } = require("../db/knex");

async function build()
{
    const store = new ConnectSessionKnexStore(
    {
        knex: knex,
        tableName: T("sessions"),
        createTable: false,          // owned by migration 0001
        cleanupInterval: 15 * 60 * 1000
    });
    // The store looks for its table once, when it is made, and fails every request for good if the
    // database did not answer then. Waiting here lets boot fail and try again with a new store.
    await store.ready;

    const hours = settings.get("SESSION_HOURS", 168);

    return session(
    {
        name: "collab.sid",
        secret: env.sessionSecret,
        store: store,
        resave: false,
        saveUninitialized: false,
        rolling: true,
        proxy: env.isProd,           // nginx terminates TLS; trust X-Forwarded-Proto
        cookie:
        {
            httpOnly: true,
            sameSite: "lax",
            secure: env.isProd,
            maxAge: hours * 60 * 60 * 1000
        }
    });
}

module.exports = { build };
