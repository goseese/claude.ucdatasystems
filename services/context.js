// Builds what Claude is sent for one reply in a chat: the system prompt and the message list.
//
// System prompt, in this order so the stable part caches (prompt caching is a prefix match):
//   1. the site's base prompt (BASE_PROMPT) and the project's instructions
//   2. the project's files as text, with a cache breakpoint after them
// A project whose text is larger than CONTEXT_BUDGET_TOKENS is not sent whole: the passages that
// best match the question (PostgreSQL full text search over file_chunks) go in front of the
// question instead, and the system prompt only lists the file names.
// Project images and scanned PDFs ride on the first user message, so they are cached with the
// conversation.
const memory = require("./memory");
const fs = require("fs");
const { knex, T } = require("../db/knex");
const settings = require("../config/settings");
const files = require("./files");
const access = require("./access");

const MAX_PROJECT_IMAGES = 20;
const SEARCH_TOKENS = 30000;        // passages added to one question in search mode

function cacheControl()
{
    return settings.get("CACHE_LONG", false) ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}

function fileBlock(name, text)
{
    return "<file name=\"" + String(name).replace(/"/g, "'") + "\">\n" + text + "\n</file>";
}

async function nativeBlock(f)
{
    const data = (await fs.promises.readFile(files.absolute(f.storage_path))).toString("base64");
    if (f.kind === "image")
    {
        return { type: "image", source: { type: "base64", media_type: f.mime, data: data } };
    }
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: data }, title: f.name };
}

// The best matching passages of a project for a question, as one text, or "" when none match.
async function searchPassages(projectId, question)
{
    const words = Array.from(new Set((String(question).toLowerCase().match(/[a-z0-9]{3,}/g) || []))).slice(0, 24);
    if (!words.length) { return ""; }
    const rows = await knex(T("file_chunks") + " as c").join(T("project_files") + " as f", "f.id", "c.file_id")
        .where("c.project_id", projectId).whereNull("f.delete_epoch")
        .whereRaw("c.tsv @@ to_tsquery('english', ?)", [words.join(" | ")])
        .select("f.name", "c.page_from", "c.page_to", "c.content")
        .select(knex.raw("ts_rank_cd(c.tsv, to_tsquery('english', ?)) as rank", [words.join(" | ")]))
        .orderBy("rank", "desc").limit(60);
    const parts = [];
    let tokens = 0;
    for (const r of rows)
    {
        const t = files.estimateTokens(r.content);
        if (tokens + t > SEARCH_TOKENS) { break; }
        tokens += t;
        const where = r.page_from ? " (page " + r.page_from + (r.page_to && r.page_to !== r.page_from ? " to " + r.page_to : "") + ")" : "";
        parts.push("<passage file=\"" + String(r.name).replace(/"/g, "'") + "\"" + (r.page_from ? " page=\"" + r.page_from + "\"" : "") + ">\n" + r.content + "\n</passage>");
    }
    return parts.join("\n\n");
}

// Returns { system, messages, mode } for the API call. `rows` are the chat's messages, oldest
// first, the newest being the question to answer; `attachments` maps message id to chat_files rows.
async function build(chat, rows, attachments, multiUser, names)
{
    const system = [{ type: "text", text: settings.get("BASE_PROMPT", "") || "You are a helpful assistant." }];
    let project = null;
    let projectFiles = [];
    let mode = "none";
    if (chat.project_id)
    {
        project = await knex(T("projects")).where({ id: chat.project_id }).first();
        // The chat's owner must still be allowed to use the project (a share can be removed).
        if (!(await access.userCanUseProject(chat.owner_id, project))) { project = null; }
    }
    if (project)
    {
        projectFiles = await knex(T("project_files")).where({ project_id: project.id, status: "ready" }).whereNull("delete_epoch").orderBy("id");
        let head = "This chat belongs to the project \"" + project.name + "\".";
        if (project.description) { head += "\nAbout the project: " + project.description; }
        if (project.instructions && project.instructions.trim()) { head += "\n\nThe project's instructions:\n" + project.instructions.trim(); }
        system.push({ type: "text", text: head });

        const textFiles = projectFiles.filter((f) => f.text_content);
        const total = textFiles.reduce((n, f) => n + f.token_estimate, 0);
        if (textFiles.length && total <= Number(settings.get("CONTEXT_BUDGET_TOKENS", 150000)))
        {
            mode = "full";
            system.push({ type: "text", text: "The project's files follow. A form feed character in a PDF's text marks a new page.\n\n<project_files>\n" + textFiles.map((f) => fileBlock(f.name, f.text_content)).join("\n\n") + "\n</project_files>", cache_control: cacheControl() });
        }
        else if (textFiles.length)
        {
            mode = "search";
            system.push({ type: "text", text: "The project's files are too large to read in full, so each question comes with the passages that best match it. The files are:\n" + textFiles.map((f) => "- " + f.name + (f.page_count ? " (" + f.page_count + " pages)" : "")).join("\n") + "\nIf the passages do not answer the question, say so and suggest words to ask with (a part name, a section title, an error code).", cache_control: cacheControl() });
        }
    }

    // The project's memory comes after the files, so saving an entry does not undo the files' cache.
    let tools = null;
    if (project)
    {
        system.push({ type: "text", text: memory.block(project) });
        tools = [memory.tool];
    }
    // What was gathered, in plain numbers, for the progress notes shown while Claude works.
    const info = { project: project ? project.name : null, textFiles: 0, pictures: 0, passages: null, attachments: 0 };
    if (mode !== "none") { info.textFiles = projectFiles.filter((f) => f.text_content).length; }
    const messages = [];
    const last = rows[rows.length - 1];
    for (const m of rows)
    {
        if (m.role === "assistant")
        {
            if (m.content) { messages.push({ role: "assistant", content: m.content + (project ? memory.siteNote(m) : "") }); }
            continue;
        }
        const content = [];
        // Project images and scanned PDFs, once, at the start of the conversation.
        if (messages.length === 0 && projectFiles.length)
        {
            const natives = projectFiles.filter((f) => f.kind === "image" || f.send_native).slice(0, MAX_PROJECT_IMAGES);
            info.pictures = natives.length;
            for (const f of natives)
            {
                content.push({ type: "text", text: "Project file: " + f.name });
                content.push(await nativeBlock(f));
            }
        }
        for (const f of attachments.get(m.id) || [])
        {
            if (f.kind === "image" || f.send_native)
            {
                content.push({ type: "text", text: "Attached file: " + f.name });
                content.push(await nativeBlock(f));
            }
            else if (f.text_content)
            {
                content.push({ type: "text", text: "Attached file:\n" + fileBlock(f.name, f.text_content) });
            }
        }
        if (mode === "search" && m.id === last.id)
        {
            const found = await searchPassages(project.id, m.content);
            info.passages = found ? found.split("<passage file=").length - 1 : 0;
            content.push({ type: "text", text: found ? "Passages from the project's files that match this question:\n\n" + found : "No passage in the project's files matched this question." });
        }
        const who = multiUser && m.user_id && names[m.user_id] ? names[m.user_id] + ": " : "";
        content.push({ type: "text", text: who + m.content });
        messages.push({ role: "user", content: content });
    }
    info.attachments = (attachments.get(last.id) || []).length;
    info.memory = !!(project && (project.memory || "").trim());
    return { system: system, messages: messages, mode: mode, project: project, info: info, tools: tools };
}

module.exports = { build, searchPassages, cacheControl };
