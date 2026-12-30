// Daily job (/etc/cron.d/claude-collab, written by deploy/install.sh): adds new Claude models to
// Administration > Models, hidden, fills in missing prices, and emails the superusers when there are new models.
const { knex } = require("../db/knex");
const env = require("../config/env");
const settings = require("../config/settings");
const activity = require("../services/activity");
const chats = require("../services/chats");
const claude = require("../services/claude");
const mail = require("../services/mail");

async function main()
{
    await settings.reload();
    const { added, priced, unpriced, priceError } = await claude.syncModels();
    if (priced.length) { console.log("prices filled in: " + priced.map((m) => m.model_id).join(", ")); }
    if (unpriced.length) { console.log("no price for: " + unpriced.map((m) => m.model_id).join(", ") + (priceError ? " (" + priceError + ")" : "")); }
    if (!added.length) { console.log("no new models"); return; }

    const ids = added.map((m) => m.model_id).join(", ");
    console.log("added: " + ids);
    await activity.record("models_added", { detail: ids }, { channel: "job" });

    const to = await chats.adminAddresses();
    if (!to.length) { console.log("nobody to email"); return; }
    const one = added.length === 1;
    const missing = new Set(unpriced.map((m) => m.model_id));
    const anyMissing = added.some((m) => missing.has(m.model_id));
    const sent = await mail.send(
    {
        kind: "admin", to: to, recipientType: "address",
        subject: settings.siteName() + ": " + (one ? "a new Claude model is available" : added.length + " new Claude models are available"),
        text: (one ? "Anthropic has a Claude model this site did not have yet:" : "Anthropic has Claude models this site did not have yet:") + "\n\n" +
              added.map((m) => "- " + m.display_name + " (" + m.model_id + ")" + (missing.has(m.model_id) ? ", no price found" : "")).join("\n") + "\n\n" +
              "Nobody can pick " + (one ? "it" : "them") + " in a chat until you " + (anyMissing ? "type in the missing prices and " : "") + "tick Shown:\n" + env.appUrl + "/admin/models\n"
    });
    if (!sent.ok) { throw new Error("the models were added, but the email was not sent: " + sent.reason); }
    console.log("emailed");
}

main()
    .catch(async (err) =>
    {
        console.error("model sync failed: " + err.message);
        await activity.record("models_sync_failed", { outcome: "failed", detail: String(err.message).slice(0, 300) }, { channel: "job" });
        process.exitCode = 1;
    })
    .finally(() => knex.destroy());
