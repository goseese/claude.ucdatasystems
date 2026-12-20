// Who may see what. A project or chat is private to its owner unless the owner shared it with
// someone (shares table). A superuser may open everything, to review feedback. Every function
// returns null for "not allowed" and "does not exist" alike, so routes answer both with the same
// 404 (middleware/errors.js notFoundError).
const { knex, T } = require("../db/knex");

async function isShared(type, resourceId, userId)
{
    const row = await knex(T("shares")).where({ resource_type: type, resource_id: resourceId, user_id: userId }).first();
    return !!row;
}

// role: owner | shared | admin.
async function roleOn(type, row, user)
{
    if (!row || row.delete_epoch !== null || !user) { return null; }
    if (row.owner_id === user.id) { return "owner"; }
    if (await isShared(type, row.id, user.id)) { return "shared"; }
    if (user.is_superadmin) { return "admin"; }
    return null;
}

async function projectFor(user, uid)
{
    const project = await knex(T("projects")).where({ uid: uid }).first();
    const role = await roleOn("project", project, user);
    return role ? { project: project, role: role, canEdit: role === "owner" || !!user.is_superadmin } : null;
}

async function chatFor(user, uid)
{
    const chat = await knex(T("chats")).where({ uid: uid }).first();
    const role = await roleOn("chat", chat, user);
    return role ? { chat: chat, role: role, canEdit: role === "owner" || !!user.is_superadmin } : null;
}

// Whether a user (by id) may still use a project's files: its owner, someone it is shared with,
// or a superuser. Checked when a chat builds its context, so removing a share takes effect at once.
async function userCanUseProject(userId, project)
{
    if (!project || project.delete_epoch !== null) { return false; }
    if (project.owner_id === userId) { return true; }
    if (await isShared("project", project.id, userId)) { return true; }
    const u = await knex(T("users")).where({ id: userId }).first();
    return !!(u && u.is_superadmin && u.delete_epoch === null);
}

// People a project or chat is shared with.
function sharedWith(type, resourceId)
{
    return knex(T("shares") + " as s").join(T("users") + " as u", "u.id", "s.user_id")
        .where({ "s.resource_type": type, "s.resource_id": resourceId })
        .select("s.id", "u.uid", "u.email", "u.display_name").orderBy("u.email");
}

// Share with the member who has exactly this email. Returns { ok } or { error } with the
// message to show. There is no search: a wrong address finds nobody.
async function shareByEmail(type, row, email, byUser)
{
    const address = String(email || "").trim().toLowerCase();
    if (!address || address.length > 254 || !address.includes("@")) { return { error: "Enter the person's full email address." }; }
    const user = await knex(T("users")).where("email", address).whereNull("delete_epoch").whereNull("disabled_epoch").first();
    if (!user) { return { error: "No member found with that email. Ask the site administrator to invite them." }; }
    if (user.id === row.owner_id) { return { error: "That is the owner. They already have access." }; }
    await knex(T("shares")).insert({ resource_type: type, resource_id: row.id, user_id: user.id, created_by: byUser.id, created_epoch: Math.floor(Date.now() / 1000) })
        .onConflict(["resource_type", "resource_id", "user_id"]).ignore();
    return { ok: true, user: user };
}

function unshare(type, resourceId, shareId)
{
    return knex(T("shares")).where({ id: shareId, resource_type: type, resource_id: resourceId }).del();
}

module.exports = { projectFor, chatFor, userCanUseProject, sharedWith, shareByEmail, unshare, isShared };
