// Which address and name an email is sent from: one sender for the whole site, from the two site
// settings MAIL_FROM_ADDRESS and MAIL_FROM_NAME (Administration > Settings > Email).
const env = require("../../config/env");
const settings = require("../../config/settings");

function generalAddress()
{
    return settings.get("MAIL_FROM_ADDRESS", "") || env.mail.resetFrom || env.mail.supportFrom || "no-reply@localhost";
}

// { address, name } for an email kind. Every kind uses the same sender.
function senderFor(kind)
{
    return { purpose: "general", address: generalAddress(), name: settings.get("MAIL_FROM_NAME", "") || settings.siteName() };
}

function settingKeys()
{
    return ["MAIL_FROM_ADDRESS", "MAIL_FROM_NAME"];
}

module.exports = { senderFor, generalAddress, settingKeys };
