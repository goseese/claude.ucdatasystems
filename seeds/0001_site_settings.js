const { knex, T } = require("../db/knex");

// Site settings. Inserted only when the key is missing so admin edits are never overwritten.
// group: general | claude | email (tabs on the admin settings page)
const DEFAULTS =
[
    { key: "SITE_NAME", value: "UC Data Systems Claude", kind: "string", group: "general", description: "Name shown in the sidebar, page titles and emails." },
    { key: "SESSION_HOURS", value: "168", kind: "int", group: "general", description: "Hours a login session stays valid without activity. Needs restart.", min: 1, max: 720 },
    { key: "PW_MIN_LENGTH", value: "8", kind: "int", group: "general", description: "Minimum password length.", min: 6, max: 128 },
    { key: "PW_REQUIRE_UPPER", value: "0", kind: "bool", group: "general", description: "Passwords must contain an upper case letter." },
    { key: "PW_REQUIRE_LOWER", value: "1", kind: "bool", group: "general", description: "Passwords must contain a lower case letter." },
    { key: "PW_REQUIRE_DIGIT", value: "1", kind: "bool", group: "general", description: "Passwords must contain a digit." },
    { key: "PW_REQUIRE_SYMBOL", value: "0", kind: "bool", group: "general", description: "Passwords must contain a symbol." },
    { key: "RESET_LINK_MINUTES", value: "1440", kind: "int", group: "general", description: "Minutes a password reset link from Forgot password stays valid.", min: 5, max: 10080 },
    { key: "ADMIN_LINK_HOURS", value: "168", kind: "int", group: "general", description: "Hours an invite or set password link made on Administration > Users stays valid (the link you copy and text to someone).", min: 1, max: 720 },
    { key: "LOGIN_MAX_FAILURES", value: "10", kind: "int", group: "general", description: "Failed logins per email or IP within the window before lockout.", min: 3, max: 100 },
    { key: "LOGIN_WINDOW_MINUTES", value: "15", kind: "int", group: "general", description: "Window for counting failed logins.", min: 1, max: 120 },
    { key: "USERS_CREATE_PROJECTS", value: "1", kind: "bool", group: "general", description: "Users can create their own projects. Off: only superusers create projects, users work in projects shared with them." },
    { key: "MAX_UPLOAD_MB", value: "200", kind: "int", group: "general", description: "Largest file a user can upload, in megabytes. Pictures and text files stop at 5 MB each, and a scanned PDF with no text at 20 MB, whatever this says.", min: 1, max: 200 },
    { key: "SITE_TIMEZONE", value: "America/Chicago", kind: "string", group: "general", description: "Time zone for dates the site writes, such as the date on a project memory entry. An IANA name, for example America/Chicago." },
    { key: "ADMIN_NOTIFY_EMAILS", value: null, kind: "string", group: "general", description: "Who is emailed when a chat reaches its spending limit or Anthropic has a new Claude model: addresses separated by commas. Blank: every superuser." },

    // Claude (services/claude.js).
    { key: "ANTHROPIC_API_KEY", value: null, kind: "secret", group: "claude", description: "Anthropic API key (sk-ant-...) from platform.claude.com, Settings, API keys. Usage is billed to that Console account." },
    { key: "DEFAULT_MODEL", value: "claude-opus-5-5", kind: "string", group: "claude", description: "Model a new chat starts with. Anyone can change the model of their chat. Pick it on Administration > Models." },
    { key: "BASE_PROMPT", value: "You are a helpful assistant on a collaboration site run by UC Data Systems. Many of the people you talk to are not technical: answer in plain language, in short steps, and ask one question at a time when you need more detail. When the project has files, answer from them first, say which file (and page, when you know it) the answer came from, and say plainly when the files do not cover the question.", kind: "text", group: "claude", description: "Instructions every chat starts with, before the project's own instructions and files." },
    { key: "CHAT_LIMIT_USD", value: "20", kind: "int", group: "claude", description: "Spending limit of a chat in US dollars, unless the chat has its own. A chat at its limit stops answering and the superusers are emailed.", min: 1, max: 10000 },
    { key: "MONTHLY_CAP_USD", value: null, kind: "int", group: "claude", description: "Stops every chat once the site's spending in the calendar month (UTC) reaches this many US dollars. Blank: no cap.", min: 1, max: 1000000 },
    { key: "CONTEXT_BUDGET_TOKENS", value: "150000", kind: "int", group: "claude", description: "A project whose files are larger than this many tokens is not sent whole: each question gets the best matching passages instead.", min: 10000, max: 800000 },
    { key: "MAX_OUTPUT_TOKENS", value: "16000", kind: "int", group: "claude", description: "Longest reply Claude may write, in tokens.", min: 1000, max: 64000 },
    { key: "CACHE_LONG", value: "0", kind: "bool", group: "claude", description: "Keep a project's files cached at Anthropic for 1 hour instead of 5 minutes. Costs more to write, saves when questions come more than 5 minutes apart." },
    { key: "WEB_FETCH", value: "1", kind: "bool", group: "claude", description: "Claude can open web links that people put in a chat (public pages and PDFs). Off: a link is only text to Claude." },
    { key: "WEB_FETCH_MAX_USES", value: "5", kind: "int", group: "claude", description: "Most links Claude may open while answering one message.", min: 1, max: 10 },
    { key: "WEB_FETCH_MAX_TOKENS", value: "25000", kind: "int", group: "claude", description: "Most text Claude reads from one web page, in tokens; the rest of a longer page is left out. 25000 is about 100 KB of text. Does not limit PDFs, which Claude reads whole.", min: 1000, max: 200000 },

    { key: "MAIL_DRIVER", value: "none", kind: "string", group: "email", description: "Outbound mail driver." },
    { key: "MAIL_FROM_ADDRESS", value: null, kind: "string", group: "email", description: "Address every email is sent from. Must be a verified sender, or on a verified domain, at the mail provider." },
    { key: "MAIL_FROM_NAME", value: null, kind: "string", group: "email", description: "Sender name; blank uses the site name." }
];

// Every driver declares the settings it needs; they land in the driver's group.
function driverSettings()
{
    const out = [];
    const mail = require("../services/mail").drivers;
    for (const d of Object.values(mail)) { for (const s of d.settings || []) { out.push(Object.assign({ group: "email", value: null }, s)); } }
    return out;
}

async function run(log)
{
    for (const s of DEFAULTS.concat(driverSettings()))
    {
        const existing = await knex(T("settings")).where({ setting_key: s.key }).first();
        if (existing)
        {
            // Group, description and bounds are owned by code; the value is the admin's.
            await knex(T("settings")).where({ id: existing.id }).update({ setting_group: s.group, description: s.description, min_value: s.min === undefined ? null : s.min, max_value: s.max === undefined ? null : s.max, needs_restart: /Needs restart/.test(s.description) ? 1 : 0 });
            continue;
        }
        await knex(T("settings")).insert(
        {
            setting_key: s.key,
            setting_value: s.value === undefined ? null : s.value,
            kind: s.kind,
            description: s.description,
            setting_group: s.group,
            min_value: s.min === undefined ? null : s.min,
            max_value: s.max === undefined ? null : s.max,
            needs_restart: /Needs restart/.test(s.description) ? 1 : 0
        });
        if (log) { log.info({ key: s.key }, "seeded setting"); }
    }
}

module.exports = { run };
