// Project memory: one text per project (projects.memory, Markdown) that every chat in the project
// is given, so a problem solved once is known the next time. Claude cannot write it. It can only
// draft an entry with the tool below, and a person saves the draft with a button (or sets it
// aside). People can also edit the whole memory on the project's Memory tab.
const { knex, T, nowEpoch } = require("../db/knex");
const settings = require("../config/settings");

const MAX_MEMORY = 100000;     // characters; about 25,000 tokens added to every chat at most
const TOOL_NAME = "draft_memory_entry";

const tool =
{
    name: TOOL_NAME,
    description: "Draft one entry for this project's memory: a problem that was fixed, its cause and the solution that worked. The person sees the draft with a Save button; nothing is stored until they press it. Call it only after the person has confirmed the fix worked (for example \"yes, that got it\"), once per problem. Do not call it while still troubleshooting, when the person has not confirmed, for a problem already in the project memory, or again for a problem you already drafted in this chat (a site note under your earlier reply says so).",
    input_schema:
    {
        type: "object",
        properties:
        {
            title: { type: "string", description: "The problem in a few words, for the entry's heading." },
            problem: { type: "string", description: "What was wrong, as the person saw it: symptoms, error codes, the equipment or part." },
            cause: { type: "string", description: "What turned out to cause it." },
            solution: { type: "string", description: "What fixed it, as steps someone else could follow." }
        },
        required: ["title", "problem", "cause", "solution"],
        additionalProperties: false
    }
};

// The system prompt block: the memory itself and when to draft an entry.
function block(project)
{
    const memory = (project.memory || "").trim();
    return "This project has a memory: notes that people saved from earlier chats, mostly problems that were fixed, with the cause and the solution. Check it first when a question looks like one of them, and say when an answer comes from the project memory.\n\n" +
        "<project_memory>\n" + (memory || "(nothing saved yet)") + "\n</project_memory>\n\n" +
        "When the person confirms that a problem is fixed (for example \"yes, that got it\" or \"that worked\"), call the " + TOOL_NAME + " tool once to draft an entry, and tell them in one short sentence that they can save it to the project memory with the button under your reply. Do not ask whether they want an entry, and do not draft one before they have confirmed the fix. If the problem is already in the memory, or you already drafted it in this chat, do not draft it again. " +
        "A line that starts with [Site note: is added by the site under your earlier replies to tell you what happened to a draft. Never write such a line yourself.";
}

// The tool call in a finished reply as a clean draft, or null.
function draftFrom(final)
{
    const call = (final.content || []).find((b) => b.type === "tool_use" && b.name === TOOL_NAME);
    if (!call || !call.input || typeof call.input !== "object") { return null; }
    const clean = (v, max) => (typeof v === "string" ? v.replace(/\u0000/g, "").trim().slice(0, max) : "");
    const draft = { title: clean(call.input.title, 160).replace(/\s+/g, " "), problem: clean(call.input.problem, 4000), cause: clean(call.input.cause, 4000), solution: clean(call.input.solution, 8000) };
    if (!draft.problem || !draft.solution) { return null; }
    if (!draft.title) { draft.title = draft.problem.split("\n")[0].slice(0, 80); }
    return draft;
}

// What Claude is told, under its own earlier reply, about a draft it made.
function siteNote(row)
{
    if (!row.memory_state) { return ""; }
    let title = "";
    try { title = JSON.parse(row.memory_draft).title; } catch (err) { /* shown without a title */ }
    const what = row.memory_state === "saved" ? "was saved to the project memory" : (row.memory_state === "dismissed" ? "was set aside by the person; do not draft it again" : "is waiting for the person to save it; do not draft it again");
    return "\n\n[Site note: your memory entry draft \"" + title + "\" " + what + ".]";
}

function today()
{
    const tz = settings.get("SITE_TIMEZONE", "America/Chicago");
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
    catch (err) { return new Date().toISOString().slice(0, 10); }
}

// One entry as Markdown: date and title in the heading, then who saved it and from which chat.
function entry(draft, user, chat)
{
    // The name alone when there is one: other people on the project should not learn an email from it.
    const who = user.display_name || user.email;
    return "## " + today() + " | " + draft.title + "\n" +
        "- Saved by: " + who + "\n" +
        "- Chat: " + chat.title + "\n\n" +
        "**Problem:** " + draft.problem + "\n\n" +
        "**Cause:** " + (draft.cause || "Not known.") + "\n\n" +
        "**Solution:** " + draft.solution + "\n";
}

// Saves a reply's draft into its project's memory. Returns { ok } or { error }.
async function saveDraft(chat, messageId, user)
{
    return knex.transaction(async (trx) =>
    {
        const m = await trx(T("messages")).where({ id: messageId, chat_id: chat.id, memory_state: "draft" }).forUpdate().first();
        if (!m) { return { error: "This entry was already saved or set aside." }; }
        const project = chat.project_id ? await trx(T("projects")).where({ id: chat.project_id }).whereNull("delete_epoch").forUpdate().first() : null;
        if (!project) { return { error: "This chat's project is gone, so there is no memory to save to." }; }
        let draft;
        try { draft = JSON.parse(m.memory_draft); } catch (err) { return { error: "This entry could not be read." }; }
        const next = ((project.memory || "").trim() ? project.memory.trim() + "\n\n" : "") + entry(draft, user, chat);
        if (next.length > MAX_MEMORY) { return { error: "The project memory is full. Open the project's Memory tab and shorten it, then save this again." }; }
        await trx(T("projects")).where({ id: project.id }).update({ memory: next, memory_updated_epoch: nowEpoch(), memory_updated_by: user.id });
        await trx(T("messages")).where({ id: m.id }).update({ memory_state: "saved" });
        return { ok: true, project: project };
    });
}

async function dismissDraft(chat, messageId)
{
    const n = await knex(T("messages")).where({ id: messageId, chat_id: chat.id, memory_state: "draft" }).update({ memory_state: "dismissed" });
    return n === 1 ? { ok: true } : { error: "This entry was already saved or set aside." };
}

// The whole memory, edited by hand on the Memory tab.
async function setMemory(project, text, user)
{
    const value = String(text || "").replace(/\u0000/g, "").replace(/\r\n/g, "\n").trim();
    if (value.length > MAX_MEMORY) { return { error: "The memory can hold " + MAX_MEMORY.toLocaleString("en-US") + " characters. This is " + value.length.toLocaleString("en-US") + "." }; }
    await knex(T("projects")).where({ id: project.id }).update({ memory: value || null, memory_updated_epoch: nowEpoch(), memory_updated_by: user.id });
    return { ok: true };
}

module.exports = { tool, TOOL_NAME, MAX_MEMORY, block, draftFrom, siteNote, saveDraft, dismissDraft, setMemory };
