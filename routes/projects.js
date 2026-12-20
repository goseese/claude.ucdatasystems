// Projects: instructions and reference files shared by every chat in the project. Private to the
// owner unless shared (services/access.js). Someone a project is shared with can read its files
// and start chats in it; only the owner (or a superuser) changes it.
const express = require("express");
const { knex, T, nowEpoch, insertId } = require("../db/knex");
const { requireLogin } = require("../middleware/auth");
const { notFoundError } = require("../middleware/errors");
const { uidParam } = require("../middleware/ids");
const settings = require("../config/settings");
const access = require("../services/access");
const files = require("../services/files");
const projectFiles = require("../services/projectFiles");
const activity = require("../services/activity");
const logger = require("../config/logger");

const router = express.Router();
router.use(requireLogin);
router.param("uid", uidParam);
router.param("fuid", uidParam);

const url = (p) => "/projects/" + String(p.uid).toLowerCase();

function mayCreate(user)
{
    return !!user.is_superadmin || !!settings.get("USERS_CREATE_PROJECTS", true);
}

router.get("/", async (req, res, next) =>
{
    try
    {
        const all = req.user.is_superadmin && req.query.all === "1";
        const q = knex(T("projects") + " as p").join(T("users") + " as u", "u.id", "p.owner_id").whereNull("p.delete_epoch")
            .select("p.uid", "p.name", "p.description", "p.owner_id", "p.updated_epoch", "u.display_name as owner_name", "u.email as owner_email")
            .select(knex.raw("(select count(*) from project_files f where f.project_id = p.id and f.delete_epoch is null) as file_count"))
            .orderBy("p.name").limit(500);
        if (req.user.is_superadmin) { q.select(knex.raw("(select coalesce(sum(c.total_cost), 0) from chats c where c.project_id = p.id) as cost")); }
        if (!all)
        {
            q.where(function ()
            {
                this.where("p.owner_id", req.user.id).orWhereIn("p.id", knex(T("shares")).where({ resource_type: "project", user_id: req.user.id }).select("resource_id"));
            });
        }
        res.render("projects/index", { title: "Projects", rows: await q, all: all, mayCreate: mayCreate(req.user) });
    }
    catch (err) { next(err); }
});

router.post("/", async (req, res, next) =>
{
    try
    {
        if (!mayCreate(req.user)) { return next(notFoundError()); }
        const name = String(req.body.name || "").replace(/\s+/g, " ").trim().slice(0, 120);
        if (!name)
        {
            req.flash("danger", "Give the project a name.");
            return res.redirect("/projects");
        }
        const now = nowEpoch();
        const id = insertId(await knex(T("projects")).insert({ owner_id: req.user.id, name: name, description: String(req.body.description || "").trim().slice(0, 500) || null, created_epoch: now, updated_epoch: now }).returning("id"));
        const project = await knex(T("projects")).where({ id: id }).first();
        await activity.log(req, "project_created", { entity_type: "project", entity_uid: project.uid, detail: name });
        res.redirect(url(project));
    }
    catch (err) { next(err); }
});

router.get("/:uid", async (req, res, next) =>
{
    try
    {
        const found = await access.projectFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const project = found.project;
        const fileRows = await knex(T("project_files")).where({ project_id: project.id }).whereNull("delete_epoch")
            .select("uid", "name", "kind", "size_bytes", "status", "error", "token_estimate", "page_count", "send_native", "ocr_page", "created_epoch").orderBy("name");
        // Chats in the project that this user may open: their own and those shared with them
        // (every chat for a superuser).
        const chatQ = knex(T("chats") + " as c").join(T("users") + " as u", "u.id", "c.owner_id").where("c.project_id", project.id).whereNull("c.delete_epoch")
            .select("c.uid", "c.title", "c.updated_epoch", "c.owner_id", "c.total_cost", "u.display_name as owner_name", "u.email as owner_email").orderBy("c.updated_epoch", "desc").limit(300);
        if (!req.user.is_superadmin)
        {
            chatQ.where(function ()
            {
                this.where("c.owner_id", req.user.id).orWhereIn("c.id", knex(T("shares")).where({ resource_type: "chat", user_id: req.user.id }).select("resource_id"));
            });
        }
        const chatRows = await chatQ;
        const owner = await knex(T("users")).where({ id: project.owner_id }).first();
        const view =
        {
            title: project.name,
            project: { uid: String(project.uid).toLowerCase(), name: project.name, description: project.description || "", instructions: project.instructions || "" },
            role: found.role, canEdit: found.canEdit, files: fileRows, chats: chatRows,
            owner: { name: owner.display_name || owner.email, isMe: owner.id === req.user.id },
            shares: found.canEdit ? await access.sharedWith("project", project.id) : [],
            sizes: projectFiles.summary(fileRows, Number(settings.get("CONTEXT_BUDGET_TOKENS", 150000))),
            maxMb: Number(settings.get("MAX_UPLOAD_MB", 200)), cost: null, tab: ["files", "instructions", "sharing", "memory"].includes(req.query.tab) ? req.query.tab : "chats",
            memory: { text: project.memory || "", max: require("../services/memory").MAX_MEMORY, when: project.memory_updated_epoch, by: null }
        };
        if (project.memory_updated_by)
        {
            const who = await knex(T("users")).where({ id: project.memory_updated_by }).first();
            view.memory.by = who ? (who.display_name || who.email) : null;
        }
        if (req.user.is_superadmin)
        {
            const r = await knex(T("chats")).where({ project_id: project.id }).sum({ n: "total_cost" }).first();
            view.cost = Number(r.n || 0);
        }
        res.render("projects/show", view);
    }
    catch (err) { next(err); }
});

// The project's memory, edited by hand. Anyone who can use the project may change it.
router.post("/:uid/memory", async (req, res, next) =>
{
    try
    {
        const found = await access.projectFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const r = await require("../services/memory").setMemory(found.project, req.body.memory, req.user);
        if (r.error) { req.flash("danger", r.error); }
        else
        {
            await activity.log(req, "memory_edited", { entity_type: "project", entity_uid: found.project.uid, detail: found.project.name });
            req.flash("success", "Memory saved.");
        }
        res.redirect(url(found.project) + "?tab=memory");
    }
    catch (err) { next(err); }
});

async function editable(req)
{
    const found = await access.projectFor(req.user, req.params.uid);
    return found && found.canEdit ? found.project : null;
}

router.post("/:uid", async (req, res, next) =>
{
    try
    {
        const project = await editable(req);
        if (!project) { return next(notFoundError()); }
        const name = String(req.body.name || "").replace(/\s+/g, " ").trim().slice(0, 120);
        if (!name)
        {
            req.flash("danger", "The project needs a name.");
            return res.redirect(url(project) + "?tab=instructions");
        }
        await knex(T("projects")).where({ id: project.id }).update(
        {
            name: name, description: String(req.body.description || "").trim().slice(0, 500) || null,
            instructions: String(req.body.instructions || "").slice(0, 50000) || null, updated_epoch: nowEpoch()
        });
        req.flash("success", "Saved.");
        res.redirect(url(project) + "?tab=instructions");
    }
    catch (err) { next(err); }
});

router.post("/:uid/delete", async (req, res, next) =>
{
    try
    {
        const project = await editable(req);
        if (!project) { return next(notFoundError()); }
        await knex(T("projects")).where({ id: project.id }).update({ delete_epoch: nowEpoch() });
        await activity.log(req, "project_deleted", { entity_type: "project", entity_uid: project.uid, detail: project.name });
        req.flash("success", "Project deleted. Its chats are kept, without the project's files.");
        res.redirect("/projects");
    }
    catch (err) { next(err); }
});

// Upload files (the page posts them with fetch and reads this JSON answer).
router.post("/:uid/files", (req, res, next) =>
{
    files.uploader(50).array("files", 50)(req, res, async (uploadErr) =>
    {
        const fs = require("fs");
        const clean = async () => { for (const f of req.files || []) { await fs.promises.unlink(f.path).catch(() => {}); } };
        try
        {
            const project = await editable(req);
            if (!project) { await clean(); return next(notFoundError()); }
            if (uploadErr)
            {
                await clean();
                return res.status(422).json({ error: uploadErr.code === "LIMIT_FILE_SIZE" ? "A file is larger than " + settings.get("MAX_UPLOAD_MB", 200) + " MB." : "The upload did not arrive whole. Try again." });
            }
            const total = { added: 0, failed: 0, skipped: 0, errors: [], reading: [] };
            for (const up of req.files || [])
            {
                try
                {
                    const r = await projectFiles.addUpload(project, up, req.user.id);
                    total.added += r.added; total.failed += r.failed; total.skipped += r.skipped;
                    total.errors = total.errors.concat(r.errors);
                    total.reading = total.reading.concat(r.reading || []);
                }
                catch (err)
                {
                    logger.error({ reqId: req.id, err: err }, "project upload failed");
                    total.failed++;
                    total.errors.push(files.originalName(up) + ": could not be saved.");
                }
            }
            await knex(T("projects")).where({ id: project.id }).update({ updated_epoch: nowEpoch() });
            await activity.log(req, "project_files_added", { entity_type: "project", entity_uid: project.uid, detail: total.added + " added, " + total.failed + " failed, " + total.skipped + " skipped" });
            total.errors = total.errors.slice(0, 20);
            res.json(total);
        }
        catch (err) { next(err); }
    });
});

// Progress of scanned PDFs being read, polled by the Files tab (public/js/upload.js).
router.get("/:uid/reading", async (req, res, next) =>
{
    try
    {
        const found = await access.projectFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const rows = await knex(T("project_files")).where({ project_id: found.project.id, status: "reading" }).whereNull("delete_epoch").select("uid", "ocr_page", "page_count");
        res.json({ files: rows.map((r) => ({ uid: String(r.uid).toLowerCase(), done: r.ocr_page || 0, pages: r.page_count || 0 })) });
    }
    catch (err) { next(err); }
});

router.get("/:uid/files/:fuid", async (req, res, next) =>
{
    try
    {
        const found = await access.projectFor(req.user, req.params.uid);
        if (!found) { return next(notFoundError()); }
        const f = await knex(T("project_files")).where({ uid: req.params.fuid, project_id: found.project.id }).whereNull("delete_epoch").first();
        if (!f) { return next(notFoundError()); }
        res.set("X-Content-Type-Options", "nosniff");
        res.download(files.absolute(f.storage_path), f.name.split("/").pop());
    }
    catch (err) { next(err); }
});

router.post("/:uid/files/:fuid/delete", async (req, res, next) =>
{
    try
    {
        const project = await editable(req);
        if (!project) { return next(notFoundError()); }
        const f = await knex(T("project_files")).where({ uid: req.params.fuid, project_id: project.id }).whereNull("delete_epoch").first();
        if (!f) { return next(notFoundError()); }
        await projectFiles.removeFile(f);
        req.flash("success", f.name + " removed.");
        res.redirect(url(project) + "?tab=files");
    }
    catch (err) { next(err); }
});

router.post("/:uid/share", async (req, res, next) =>
{
    try
    {
        const project = await editable(req);
        if (!project) { return next(notFoundError()); }
        const r = await access.shareByEmail("project", project, req.body.email, req.user);
        if (r.ok) { await activity.log(req, "project_shared", { entity_type: "project", entity_uid: project.uid, detail: r.user.email }); }
        req.flash(r.ok ? "success" : "danger", r.ok ? "Shared with " + r.user.email + "." : r.error);
        res.redirect(url(project) + "?tab=sharing");
    }
    catch (err) { next(err); }
});

router.post("/:uid/unshare", async (req, res, next) =>
{
    try
    {
        const project = await editable(req);
        if (!project) { return next(notFoundError()); }
        if (/^\d{1,9}$/.test(String(req.body.share))) { await access.unshare("project", project.id, Number(req.body.share)); }
        req.flash("success", "Access removed.");
        res.redirect(url(project) + "?tab=sharing");
    }
    catch (err) { next(err); }
});

module.exports = router;
