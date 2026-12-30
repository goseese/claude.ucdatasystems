// Chats: creating one, the spending limits, and sending a message through to Claude.
const memory = require("./memory");
const fs = require("fs");
const { knex, T, nowEpoch, insertId } = require("../db/knex");
const settings = require("../config/settings");
const logger = require("../config/logger");
const env = require("../config/env");
const claude = require("./claude");
const context = require("./context");
const files = require("./files");
const mail = require("./mail");
const activity = require("./activity");

const BUSY_SECONDS = 900;      // a reply still marked busy after this long is taken as lost

async function create(user, project)
{
    const now = nowEpoch();
    const id = insertId(await knex(T("chats")).insert(
    {
        owner_id: user.id, project_id: project ? project.id : null, title: "New chat",
        model: await claude.defaultModel(), created_epoch: now, updated_epoch: now
    }).returning("id"));
    return knex(T("chats")).where({ id: id }).first();
}

function limitOf(chat)
{
    return chat.limit_usd !== null && chat.limit_usd !== undefined ? Number(chat.limit_usd) : Number(settings.get("CHAT_LIMIT_USD", 20));
}

function atLimit(chat)
{
    return Number(chat.total_cost) >= limitOf(chat);
}

// The site's spending since the start of this calendar month (UTC).
async function monthSpend()
{
    const d = new Date();
    const start = Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
    const r = await knex(T("messages")).where("created_epoch", ">=", start).sum({ n: "cost_usd" }).first();
    return Number(r.n || 0);
}

async function adminAddresses()
{
    const listed = String(settings.get("ADMIN_NOTIFY_EMAILS", "") || "").split(/[,;\s]+/).map((a) => a.trim()).filter((a) => a.includes("@"));
    if (listed.length) { return listed; }
    const rows = await knex(T("users")).where({ is_superadmin: true }).whereNull("delete_epoch").whereNull("disabled_epoch").select("email");
    return rows.map((r) => r.email);
}

// Tells the superusers once that a chat is at its limit. Raising the limit clears
// limit_notified_epoch (routes/chats.js), so the next time it is hit they are told again.
async function notifyLimit(chat)
{
    const claimed = await knex(T("chats")).where({ id: chat.id }).whereNull("limit_notified_epoch").update({ limit_notified_epoch: nowEpoch() });
    if (claimed !== 1) { return; }
    const owner = await knex(T("users")).where({ id: chat.owner_id }).first();
    const project = chat.project_id ? await knex(T("projects")).where({ id: chat.project_id }).first() : null;
    const fresh = await knex(T("chats")).where({ id: chat.id }).first();
    const to = await adminAddresses();
    await activity.record("chat_limit_reached", { entity_type: "chat", entity_uid: chat.uid, detail: chat.title + ", $" + Number(fresh.total_cost).toFixed(2) + " of $" + limitOf(fresh).toFixed(2) }, { channel: "job" });
    if (!to.length) { return; }
    await mail.send(
    {
        kind: "admin", to: to, recipientType: "address",
        subject: settings.siteName() + ": a chat reached its spending limit",
        text: "The chat \"" + chat.title + "\" has reached its spending limit and will not answer until the limit is raised.\n\n" +
              "Owner: " + (owner ? (owner.display_name ? owner.display_name + " <" + owner.email + ">" : owner.email) : "unknown") + "\n" +
              "Project: " + (project ? project.name : "none") + "\n" +
              "Spent: $" + Number(fresh.total_cost).toFixed(2) + "\n" +
              "Limit: $" + limitOf(fresh).toFixed(2) + "\n\n" +
              "Open the chat to raise its limit:\n" + env.appUrl + "/chats/" + String(chat.uid).toLowerCase() + "\n"
    });
}

async function notifyCap(spent, cap)
{
    // At most one email a day for the monthly cap.
    const since = nowEpoch() - 86400;
    const r = await knex(T("notifications")).where({ kind: "admin" }).where("epoch", ">=", since).where("subject", "like", "%monthly spending cap%").first();
    if (r) { return; }
    const to = await adminAddresses();
    if (!to.length) { return; }
    await mail.send(
    {
        kind: "admin", to: to, recipientType: "address",
        subject: settings.siteName() + ": the monthly spending cap was reached",
        text: "The site has spent $" + spent.toFixed(2) + " this month, which reaches the monthly cap of $" + cap.toFixed(2) + ". No chat will answer until the cap is raised (Administration, Settings, Claude) or the month ends.\n"
    });
}

// Stores the files attached to a message. Unsupported or unreadable files are reported, not kept.
async function saveAttachments(chat, messageId, uploads)
{
    const problems = [];
    for (const up of uploads || [])
    {
        const name = files.originalName(up);
        const kind = files.kindOf(name);
        if (!kind || kind === "zip")
        {
            await fs.promises.unlink(up.path).catch(() => {});
            problems.push(name + (kind === "zip" ? ": add zip files to a project instead." : ": this type of file is not supported."));
            continue;
        }
        const rel = await files.store(up.path, "c" + chat.id, name);
        const info = await files.extract(files.absolute(rel), name, up.size);
        if (info.error)
        {
            await files.remove(rel);
            problems.push(name + ": " + info.error);
            continue;
        }
        await knex(T("chat_files")).insert(
        {
            chat_id: chat.id, message_id: messageId, name: name, mime: info.mime, kind: info.kind, size_bytes: up.size,
            storage_path: rel, text_content: info.text ? info.text.replace(/\u0000/g, "") : null, send_native: info.sendNative, created_epoch: nowEpoch()
        });
    }
    return problems;
}

async function discard(uploads)
{
    for (const up of uploads || []) { await fs.promises.unlink(up.path).catch(() => {}); }
}

// Sends one message and streams the reply through emit(event). Events:
//   { type: "user", id, problems }   the message was saved (problems: attachments left out)
//   { type: "text", text }           a piece of the reply
//   { type: "done", id, title }      the reply is saved
//   { type: "error", message }       nothing more will come
// Cost fields are added to "done" only when the sender is a superuser (showCost).
async function send(chat, user, text, uploads, emit, showCost)
{
    if (!claude.configured())
    {
        await discard(uploads);
        return emit({ type: "error", message: "This site is not connected to Claude yet. The site administrator needs to add the API key." });
    }
    if (atLimit(chat))
    {
        await discard(uploads);
        await notifyLimit(chat);
        return emit({ type: "error", limit: true, message: "This chat has reached its usage limit. The site administrator has been notified." });
    }
    const cap = Number(settings.get("MONTHLY_CAP_USD", 0) || 0);
    if (cap > 0)
    {
        const spent = await monthSpend();
        if (spent >= cap)
        {
            await discard(uploads);
            await notifyCap(spent, cap);
            return emit({ type: "error", limit: true, message: "The site has reached its usage limit for this month. The site administrator has been notified." });
        }
    }
    const price = await knex(T("model_prices")).where({ model_id: chat.model }).first();
    if (!price || price.hidden)
    {
        await discard(uploads);
        return emit({ type: "error", message: "The model picked for this chat is not available. Pick another model at the top of the chat." });
    }
    const now = nowEpoch();
    const claimed = await knex(T("chats")).where({ id: chat.id }).where(function () { this.whereNull("busy_epoch").orWhere("busy_epoch", "<", now - BUSY_SECONDS); }).update({ busy_epoch: now });
    if (claimed !== 1)
    {
        await discard(uploads);
        return emit({ type: "error", message: "Claude is still answering the last message in this chat. Wait for it to finish." });
    }

    let title = chat.title;
    try
    {
        const userMessageId = insertId(await knex(T("messages")).insert({ chat_id: chat.id, user_id: user.id, role: "user", content: text, created_epoch: now }).returning("id"));
        const problems = await saveAttachments(chat, userMessageId, uploads);
        if (chat.title === "New chat")
        {
            title = text.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
            await knex(T("chats")).where({ id: chat.id }).update({ title: title });
        }
        emit({ type: "user", id: String(userMessageId), problems: problems });

        const rows = await knex(T("messages")).where({ chat_id: chat.id }).orderBy("id");
        const attachments = new Map();
        for (const f of await knex(T("chat_files")).where({ chat_id: chat.id }).orderBy("id"))
        {
            if (!attachments.has(f.message_id)) { attachments.set(f.message_id, []); }
            attachments.get(f.message_id).push(f);
        }
        const writers = Array.from(new Set(rows.filter((r) => r.user_id).map((r) => r.user_id)));
        const names = {};
        for (const u of await knex(T("users")).whereIn("id", writers.length ? writers : [0]).select("id", "display_name", "email"))
        {
            names[u.id] = u.display_name || u.email;
        }
        const built = await context.build(chat, rows, attachments, writers.length > 1, names);

        // Progress notes for the person waiting (public/js/chat.js lists them with a timer).
        const note = (text) => emit({ type: "status", text: text });
        const many = (n, one, more) => n + " " + (n === 1 ? one : more);
        const info = built.info;
        if (info.attachments) { note("Read " + many(info.attachments, "attachment", "attachments") + " from your message."); }
        if (built.mode === "full") { note("Read " + many(info.textFiles, "file", "files") + " from the project " + info.project + "."); }
        if (built.mode === "search") { note("The project's files are large, so searched them for your question: " + (info.passages ? many(info.passages, "matching passage", "matching passages") + " found." : "no matching passage found.")); }
        if (info.pictures) { note("Added " + many(info.pictures, "picture or scanned page set", "pictures or scanned page sets") + " from the project."); }
        if (info.memory) { note("Read the project's memory of problems already solved."); }
        if (rows.length > 1) { note("Included the earlier messages in this chat (" + (rows.length - 1) + ")."); }
        const modelName = price.display_name || chat.model;
        note("Sending your question to " + modelName + ".");
        const short = (s) => (s.length > 100 ? s.slice(0, 97) + "..." : s);

        let final;
        try
        {
            final = await claude.reply({ model: chat.model, system: built.system, messages: built.messages, tools: built.tools, cacheControl: context.cacheControl() },
            {
                started: () => note(modelName + " received it and is working."),
                thinking: (piece) => emit({ type: "thinking", text: piece }),
                text: (piece) => emit({ type: "text", text: piece }),
                opening: (link) => note("Opening " + short(link) + "."),
                opened: (link, pageTitle, problem) => note((problem ? "Could not open " : "Read ") + short(pageTitle || link) + ".")
            });
        }
        catch (err)
        {
            const why = claude.explain(err);
            logger.error({ chat: chat.uid, model: chat.model, err: why.detail }, "claude request failed");
            await knex(T("messages")).insert({ chat_id: chat.id, role: "assistant", content: "", model: chat.model, error: why.detail, created_epoch: nowEpoch() });
            await activity.record("claude_error", { entity_type: "chat", entity_uid: chat.uid, outcome: "failed", detail: why.detail }, { channel: "job" });
            return emit({ type: "error", message: why.message, detail: showCost ? why.detail : undefined });
        }

        let answer = final.text;
        // A memory entry Claude drafted (services/memory.js). It is only a draft until a person saves it.
        const draft = built.project ? memory.draftFrom(final) : null;
        if (draft && !answer.trim()) { answer = "I wrote up this fix for the project memory. Save it below if it looks right."; }
        if (final.stop_reason === "refusal" && !answer) { answer = "Claude declined to answer this message."; }
        if (final.stop_reason === "max_tokens") { answer += "\n\n(The reply was cut off because it reached the length limit. Ask Claude to continue.)"; }
        if (final.stop_reason === "pause_turn") { answer += (answer ? "\n\n" : "") + "(Claude stopped before it was finished. Ask Claude to continue.)"; }
        const usage = final.usage || {};
        const dollars = final.usages.reduce((sum, u) => sum + claude.cost(u, price), 0);
        const replyId = insertId(await knex(T("messages")).insert(
        {
            chat_id: chat.id, role: "assistant", content: answer, model: chat.model,
            input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
            cache_write_tokens: usage.cache_creation_input_tokens || 0, cache_read_tokens: usage.cache_read_input_tokens || 0,
            cost_usd: dollars.toFixed(6), stop_reason: final.stop_reason || null, created_epoch: nowEpoch(),
            memory_draft: draft ? JSON.stringify(draft) : null, memory_state: draft ? "draft" : null
        }).returning("id"));
        await knex(T("chats")).where({ id: chat.id }).update({ total_cost: knex.raw("total_cost + ?", [dollars.toFixed(6)]), updated_epoch: nowEpoch() });
        const fresh = await knex(T("chats")).where({ id: chat.id }).first();
        const done = { type: "done", id: String(replyId), title: title, full: answer };
        if (draft) { done.memory = draft; }
        if (showCost)
        {
            done.cost = dollars;
            done.total = Number(fresh.total_cost);
            done.tokens = { input: usage.input_tokens || 0, output: usage.output_tokens || 0, cacheWrite: usage.cache_creation_input_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0 };
        }
        emit(done);
        if (atLimit(fresh)) { await notifyLimit(fresh); }
    }
    finally
    {
        await knex(T("chats")).where({ id: chat.id }).update({ busy_epoch: null });
    }
}

module.exports = { create, send, limitOf, atLimit, monthSpend, adminAddresses };
