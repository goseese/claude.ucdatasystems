// Adds uploaded files to a project: stores each one, pulls its text out, and cuts the text into
// searchable pieces (file_chunks). A zip becomes one file per supported file inside it.
const fs = require("fs");
const { knex, T, nowEpoch, insertId } = require("../db/knex");
const files = require("./files");

async function insertFile(project, name, storagePath, size, userId)
{
    const info = await files.extract(files.absolute(storagePath), name, size, true);
    const row =
    {
        project_id: project.id, name: name, mime: info.mime || "application/octet-stream", kind: info.kind || "text",
        size_bytes: size, storage_path: storagePath, status: info.error ? "failed" : (info.needsOcr ? "reading" : "ready"), error: info.error,
        ocr_page: info.needsOcr ? 0 : null,
        // PostgreSQL text cannot hold a NUL character.
        text_content: info.text ? info.text.replace(/\u0000/g, "") : null,
        token_estimate: info.text ? files.estimateTokens(info.text) : 0,
        page_count: info.pages, send_native: info.sendNative, created_epoch: nowEpoch(), created_by: userId
    };
    const id = insertId(await knex(T("project_files")).insert(row).returning("id"));
    if (row.text_content)
    {
        const chunks = files.chunk(row.text_content, info.kind === "pdf").map((c) => Object.assign({ file_id: id, project_id: project.id }, c));
        for (let i = 0; i < chunks.length; i += 200)
        {
            await knex(T("file_chunks")).insert(chunks.slice(i, i + 200));
        }
    }
    if (info.needsOcr) { require("./ocr").enqueue(id); }
    return { id: id, failed: !!info.error, error: info.error, reading: info.needsOcr ? info.pages : 0 };
}

// One multer file. Returns { added, failed, skipped, errors: [text] }.
async function addUpload(project, upload, userId)
{
    const name = files.originalName(upload);
    const kind = files.kindOf(name);
    const folder = "p" + project.id;
    // reading: names of scanned PDFs whose pages are now being read in the background.
    const out = { added: 0, failed: 0, skipped: 0, errors: [], reading: [] };
    if (!kind)
    {
        await fs.promises.unlink(upload.path).catch(() => {});
        out.skipped = 1;
        out.errors.push(name + ": this type of file is not supported.");
        return out;
    }
    if (kind === "zip")
    {
        let unpacked;
        try { unpacked = files.unzip(upload.path); }
        catch (err)
        {
            out.failed = 1;
            out.errors.push(name + ": " + err.message);
            return out;
        }
        finally { await fs.promises.unlink(upload.path).catch(() => {}); }
        out.skipped = unpacked.skipped;
        for (const f of unpacked.files)
        {
            let data;
            try { data = f.read(); }
            catch (err) { out.failed++; out.errors.push(f.name + ": could not be unpacked."); continue; }
            const rel = await files.storeBuffer(data, folder, f.name);
            const r = await insertFile(project, f.name, rel, data.length, userId);
            if (r.failed) { out.failed++; out.errors.push(f.name + ": " + r.error); } else { out.added++; }
            if (r.reading) { out.reading.push({ name: f.name, pages: r.reading }); }
        }
        if (!unpacked.files.length) { out.errors.push(name + ": no supported files inside."); }
        return out;
    }
    const rel = await files.store(upload.path, folder, name);
    const r = await insertFile(project, name, rel, upload.size, userId);
    if (r.failed) { out.failed = 1; out.errors.push(name + ": " + r.error); } else { out.added = 1; }
    if (r.reading) { out.reading.push({ name: name, pages: r.reading }); }
    return out;
}

async function removeFile(file)
{
    await knex(T("project_files")).where({ id: file.id }).update({ delete_epoch: nowEpoch(), text_content: null });
    await knex(T("file_chunks")).where({ file_id: file.id }).del();
    await files.remove(file.storage_path);
}

// What a project's files add up to, for the project page: { tokens, mode }.
function summary(rows, budget)
{
    const tokens = rows.filter((f) => f.status === "ready").reduce((n, f) => n + f.token_estimate, 0);
    return { tokens: tokens, mode: tokens > budget ? "search" : "full" };
}

module.exports = { addUpload, removeFile, summary };
