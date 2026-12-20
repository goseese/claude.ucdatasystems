// Chats. A chat is private to its owner unless shared (services/access.js). Cost and limit
// figures are put on a page or in a reply's events only for a superuser; nothing here sends them
// to anyone else.
const express = require("express");
const { knex, T, nowEpoch } = require("../db/knex");
const { requireLogin } = require("../middleware/auth");
const { notFoundError } = require("../middleware/errors");
const { uidParam, isUuid } = require("../middleware/ids");
const access = require("../services/access");
const chats = require("../services/chats");
const claude = require("../services/claude");
const files = require("../services/files");
const activity = require("../services/activity");
const logger = require("../config/logger");

const router = express.Router();
router.use(requireLogin);
router.param("uid", uidParam);
router.param("fuid", uidParam);

const MAX_MESSAGE = 100000;
const url = (chat) => "/chats/" + String(chat.uid).toLowerCase();

// Chats a user may see: their own and those shared with them; all=1 lists every chat for a superuser.
router.get("/", async (req, res, next) =>
{
    try
    {
        const all = req.user.is_superadmin && req.query.all === "1";
        const q = knex(T("chats") + " as c").leftJoin(T("projects") + " as p", "p.id", "c.project_id").join(T("users") + " as u", "u.id", "c.owner_id")
            .whereNull("c.delete_epoch")
            .select("c.uid", "c.title", "c.updated_epoch", "c.owner_id", "c.total_cost", "c.limit_usd", "p.name as project_name", "p.uid as project_uid", "u.display_name as owner_name", "u.email as owner_email")
            .orderBy("c.updated_epoch", "desc").limit(500);
        if (!all)
        {
            q.where(function ()
            {
                this.where("c.owner_id", req.user.id).orWhereIn("c.id", knex(T("shares")).where({ resource_type: "chat", user_id: req.user.id }).select("resource_id"));
            });
        }
        res.render("chats/index", { title: "Chats", rows: await q, all: all });
    }
    catch (err) { next(err); }
});

// New chat, optionally in a project the user may use.
router.post("/", async (req, res, next) =>
{
    try
    {
        let project = null;
        if (req.body.project)
        {
            if (!isUuid(req.body.project)) { return next(notFoundError()); }
            const found = await access.projectFor(req.user, req.body.project);
            if (!found) { return next(notFoundError()); }
            project = found.project;
        }
        const chat = await chats.create(req.user, project);
        res.redirect(url(chat));
    }
    catch (err) { next(err); }
});

router.get("/:uid", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const chat = found.chat;
        const isSuper = !!req.user.is_superadmin;
        const cols = ["m.id", "m.role", "m.content", "m.user_id", "m.created_epoch", "m.model", "m.memory_draft", "m.memory_state", "u.display_name", "u.email"];
        // A reply's error text can quote the API, so only a superuser's page gets it.
        if (isSuper) { cols.push("m.cost_usd", "m.input_tokens", "m.output_tokens", "m.cache_write_tokens", "m.cache_read_tokens", "m.error"); }
        else { cols.push(knex.raw("(m.error is not null) as failed")); }
        const messages = await knex(T("messages") + " as m").leftJoin(T("users") + " as u", "u.id", "m.user_id").where("m.chat_id", chat.id).select(cols).orderBy("m.id");
        const attached = await knex(T("chat_files")).where({ chat_id: chat.id }).select("uid", "message_id", "name", "kind").orderBy("id");
        const project = chat.project_id ? await knex(T("projects")).where({ id: chat.project_id }).whereNull("delete_epoch").first() : null;
        const owner = await knex(T("users")).where({ id: chat.owner_id }).first();
        const view =
        {
            title: chat.title, chat: { uid: String(chat.uid).toLowerCase(), title: chat.title, model: chat.model }, role: found.role, canEdit: found.canEdit,
            messages: messages, attached: attached, models: await claude.models(),
            project: project ? { uid: String(project.uid).toLowerCase(), name: project.name } : null,
            owner: { name: owner.display_name || owner.email, isMe: owner.id === req.user.id },
            shares: found.canEdit ? await access.sharedWith("chat", chat.id) : [],
            connected: claude.configured(), atLimit: chats.atLimit(chat), cost: null,
            fullHeight: true, openShare: found.canEdit && req.query.share === "1"
        };
        if (isSuper) { view.cost = { total: Number(chat.total_cost), limit: chats.limitOf(chat), own: chat.limit_usd !== null }; }
        res.render("chats/show", view);
    }
    catch (err) { next(err); }
});

// Send a message; the reply streams back as server sent events (one JSON object per data line).
router.post("/:uid/messages", (req, res, next) =>
{
    files.uploader(10).array("files", 10)(req, res, async (uploadErr) =>
    {
        const clean = () => chatsDiscard(req.files);
        try
        {
            const found = await access.chatFor(req.user, req.params.uid);
            if (!found) { await clean(); return next(notFoundError()); }
            res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
            res.flushHeaders();
            const emit = (event) => { if (!res.writableEnded) { res.write("data: " + JSON.stringify(event) + "\n\n"); } };
            // A comment line every 15 seconds keeps the connection open while Claude is thinking.
            const beat = setInterval(() => { if (!res.writableEnded) { res.write(": wait\n\n"); } }, 15000);
            try
            {
                const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
                if (uploadErr)
                {
                    await clean();
                    emit({ type: "error", message: uploadErr.code === "LIMIT_FILE_SIZE" ? "A file is too large to attach." : "The files could not be attached." });
                }
                else if (!text) { await clean(); emit({ type: "error", message: "Type a message first." }); }
                else if (text.length > MAX_MESSAGE) { await clean(); emit({ type: "error", message: "That message is too long. Put long text in a file and attach it." }); }
                else
                {
                    await chats.send(found.chat, req.user, text, req.files || [], emit, !!req.user.is_superadmin);
                }
            }
            catch (err)
            {
                logger.error({ reqId: req.id, err: err }, "chat send failed");
                emit({ type: "error", message: "Something went wrong. Please try again. Reference " + req.id });
            }
            finally
            {
                clearInterval(beat);
                res.end();
            }
        }
        catch (err) { next(err); }
    });
});

async function chatsDiscard(list)
{
    const fs = require("fs");
    for (const f of list || []) { await fs.promises.unlink(f.path).catch(() => {}); }
}

// Anyone who can open the chat can change its model; it applies from the next message.
// Save a reply's drafted memory entry into the project's memory, or set it aside. Anyone who can
// open the chat may do either.
router.post("/:uid/messages/:mid/memory", async (req, res, next) =>
{
    try
    {
        if (!/^\d{1,15}$/.test(String(req.params.mid))) { return next(notFoundError()); }
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const action = req.body && req.body.action;
        if (action !== "save" && action !== "dismiss") { return res.status(422).json({ error: "Unknown action." }); }
        const memory = require("../services/memory");
        const r = action === "save" ? await memory.saveDraft(found.chat, req.params.mid, req.user) : await memory.dismissDraft(found.chat, req.params.mid);
        if (r.error) { return res.status(409).json({ error: r.error }); }
        if (action === "save") { await activity.log(req, "memory_entry_saved", { entity_type: "project", entity_uid: r.project.uid, detail: r.project.name }); }
        res.json({ ok: true, state: action === "save" ? "saved" : "dismissed" });
    }
    catch (err) { next(err); }
});

router.post("/:uid/model", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const model = (await claude.models()).find((m) => m.model_id === req.body.model);
        if (!model) { return res.status(422).json({ error: "Pick a model from the list." }); }
        await knex(T("chats")).where({ id: found.chat.id }).update({ model: model.model_id });
        res.json({ ok: true });
    }
    catch (err) { next(err); }
});

router.post("/:uid/rename", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found || !found.canEdit) { return next(notFoundError()); }
        const title = String(req.body.title || "").replace(/\s+/g, " ").trim().slice(0, 200);
        if (title) { await knex(T("chats")).where({ id: found.chat.id }).update({ title: title }); }
        res.redirect(url(found.chat));
    }
    catch (err) { next(err); }
});

router.post("/:uid/delete", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found || !found.canEdit) { return next(notFoundError()); }
        await knex(T("chats")).where({ id: found.chat.id }).update({ delete_epoch: nowEpoch() });
        await activity.log(req, "chat_deleted", { entity_type: "chat", entity_uid: found.chat.uid, detail: found.chat.title });
        req.flash("success", "Chat deleted.");
        res.redirect("/chats");
    }
    catch (err) { next(err); }
});

router.post("/:uid/share", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found || !found.canEdit) { return next(notFoundError()); }
        const r = await access.shareByEmail("chat", found.chat, req.body.email, req.user);
        if (r.ok) { await activity.log(req, "chat_shared", { entity_type: "chat", entity_uid: found.chat.uid, detail: r.user.email }); }
        req.flash(r.ok ? "success" : "danger", r.ok ? "Shared with " + r.user.email + "." : r.error);
        res.redirect(url(found.chat) + "?share=1");
    }
    catch (err) { next(err); }
});

router.post("/:uid/unshare", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found || !found.canEdit) { return next(notFoundError()); }
        if (/^\d{1,9}$/.test(String(req.body.share))) { await access.unshare("chat", found.chat.id, Number(req.body.share)); }
        req.flash("success", "Access removed.");
        res.redirect(url(found.chat) + "?share=1");
    }
    catch (err) { next(err); }
});

// Superuser only: this chat's own spending limit. Blank goes back to the site default.
router.post("/:uid/limit", async (req, res, next) =>
{
    try
    {
        if (!req.user.is_superadmin) { return next(notFoundError()); }
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const raw = String(req.body.limit || "").trim();
        const value = raw === "" ? null : Number(raw);
        if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100000))
        {
            req.flash("danger", "Enter a limit in dollars, or leave it blank for the site default.");
            return res.redirect(url(found.chat));
        }
        // Clearing limit_notified_epoch means the next time the limit is hit the email goes out again.
        await knex(T("chats")).where({ id: found.chat.id }).update({ limit_usd: value === null ? null : value.toFixed(2), limit_notified_epoch: null });
        await activity.log(req, "chat_limit_changed", { entity_type: "chat", entity_uid: found.chat.uid, detail: value === null ? "site default" : "$" + value.toFixed(2) });
        req.flash("success", "Limit saved.");
        res.redirect(url(found.chat));
    }
    catch (err) { next(err); }
});

// A file attached to a message of this chat.
router.get("/:uid/files/:fuid", async (req, res, next) =>
{
    try
    {
        const found = await access.chatFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const f = await knex(T("chat_files")).where({ uid: req.params.fuid, chat_id: found.chat.id }).first();
        if (!f) { return next(notFoundError()); }
        res.set("X-Content-Type-Options", "nosniff");
        res.download(files.absolute(f.storage_path), f.name.split("/").pop());
    }
    catch (err) { next(err); }
});

module.exports = router;
