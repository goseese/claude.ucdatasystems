// Password links, in one place.
//   send(user): the Forgot password email (routes/auth.js), valid RESET_LINK_MINUTES.
//   adminLink(user, byUser, invite): an invite or set password link made on Administration > Users
//     (routes/admin.js), valid ADMIN_LINK_HOURS. The link is emailed and also returned, so the page
//     can show it with a Copy button (Jeff texts it to people).
// Each new link replaces the user's earlier ones (services/tokens.js issue() retires them).
const env = require("../config/env");
const settings = require("../config/settings");
const tokens = require("./tokens");
const mail = require("./mail");

function url(token)
{
    return env.appUrl + "/reset/" + token;
}

async function send(user)
{
    const minutes = settings.get("RESET_LINK_MINUTES", 1440);
    const token = await tokens.issue("password_reset", "user", user.id, minutes * 60);
    return mail.send(
    {
        kind: "reset", to: user.email, recipientType: "user", recipientId: user.id,
        subject: settings.siteName() + " password reset",
        text: "Use this link to sign in and set a new password:\n\n" + url(token) +
              "\n\nIt expires in " + (minutes >= 120 ? Math.round(minutes / 60) + " hours" : minutes + " minutes") + ". If you did not ask for this, ignore this message.\n"
    });
}

// Returns { url, hours, sent }. sent is mail.send()'s answer ({ ok, reason }), so the page can say
// whether the email went out as well.
async function adminLink(user, byUser, invite)
{
    const hours = Number(settings.get("ADMIN_LINK_HOURS", 168));
    const token = await tokens.issue("password_reset", "user", user.id, hours * 3600);
    const link = url(token);
    const from = byUser.display_name || byUser.email;
    const site = settings.siteName();
    const text = invite
        ? from + " invited you to " + site + ", a site where you can chat with Claude (an AI assistant) about shared projects.\n\n" +
          "Use this link to choose your password and sign in:\n\n" + link +
          "\n\nYou sign in with this email address: " + user.email +
          "\n\nThe link expires in " + hours + " hours. After that, use Forgot password on the sign in page.\n"
        : from + " sent you a link to set your " + site + " password.\n\n" +
          "Use this link to set your password and sign in:\n\n" + link +
          "\n\nYou sign in with this email address: " + user.email +
          "\n\nThe link expires in " + hours + " hours. After that, use Forgot password on the sign in page.\n";
    const sent = await mail.send(
    {
        kind: "welcome", to: user.email, recipientType: "user", recipientId: user.id,
        subject: invite ? "You are invited to " + site : "Your " + site + " password link",
        text: text
    });
    return { url: link, hours: hours, sent: sent };
}

module.exports = { send, adminLink };
