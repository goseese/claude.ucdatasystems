// Logs instead of sending. Active when MAIL_DRIVER=none or the chosen driver is not configured.
const logger = require("../../config/logger");
const env = require("../../config/env");

module.exports =
{
    name: "none",
    label: "None (log only)",
    settings: [],
    configured() { return true; },
    async send(msg)
    {
        // The text holds invite and reset links, which work like passwords: it goes to the log in
        // development only. In production the superuser copies the link from the user's page.
        logger.warn({ to: msg.to, replyTo: msg.replyTo && msg.replyTo.length ? msg.replyTo : undefined, subject: msg.subject, text: env.isProd ? undefined : msg.text, attachments: msg.attachments && msg.attachments.length ? msg.attachments.map((a) => a.filename + " (" + a.data.length + " bytes)") : undefined }, "mail driver 'none': not sent");
        return { ok: true, messageId: null };
    }
};
