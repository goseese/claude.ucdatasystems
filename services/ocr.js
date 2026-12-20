// Reads scanned PDFs (pages that are pictures, with no text layer) into text, in the background.
// Each page is drawn with pdftoppm (poppler-utils) and read with tesseract (tesseract-ocr), one
// page at a time so a 500 page manual never needs much memory or disk. A file being read has
// status 'reading' and ocr_page = pages done. Each page's text is kept on disk until the file is
// finished, so a restart (a deploy, a reboot) carries on from the page it had reached.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const env = require("../config/env");
const logger = require("../config/logger");
const { knex, T } = require("../db/knex");
const files = require("./files");

const DPI = 200;              // enough for manual body text; higher is slower with little gain
const WORKERS = 2;            // pages read at once (the server has 2 CPUs)
const queue = [];
let running = false;

function run(cmd, args, timeoutMs)
{
    return new Promise((resolve, reject) =>
    {
        // One thread per tesseract and a low priority, so the site stays quick while this works.
        execFile("nice", ["-n", "10", cmd].concat(args), { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", env: Object.assign({}, process.env, { OMP_THREAD_LIMIT: "1" }) }, (err, stdout) =>
        {
            if (err) { return reject(err); }
            resolve(stdout);
        });
    });
}

function workDir(fileId)
{
    return path.join(env.uploadDir, "ocr", String(fileId));
}

// The text of one page, from disk when an earlier run already read it.
async function readPage(pdf, dir, page)
{
    const done = path.join(dir, page + ".txt");
    try { return await fs.promises.readFile(done, "utf8"); } catch (err) { /* not read yet */ }
    const base = path.join(dir, "p" + page);
    await run("pdftoppm", ["-r", String(DPI), "-gray", "-png", "-singlefile", "-f", String(page), "-l", String(page), pdf, base], 180000);
    let text = "";
    try { text = await run("tesseract", [base + ".png", "stdout", "-l", "eng", "--psm", "3"], 300000); }
    finally { await fs.promises.unlink(base + ".png").catch(() => {}); }
    // Written under another name first, so a page cut short by a restart is never taken as done.
    await fs.promises.writeFile(done + ".part", text);
    await fs.promises.rename(done + ".part", done);
    return text;
}

async function fail(fileId, message)
{
    await knex(T("project_files")).where({ id: fileId }).update({ status: "failed", error: message.slice(0, 290), ocr_page: null });
}

async function readFile(fileId)
{
    const row = await knex(T("project_files")).where({ id: fileId, status: "reading" }).whereNull("delete_epoch").first();
    if (!row) { return; }
    const pdf = files.absolute(row.storage_path);
    const dir = workDir(fileId);
    const pages = Number(row.page_count || 0);
    if (!pages) { return fail(fileId, "Could not count the pages of this PDF, so it cannot be read."); }
    await fs.promises.mkdir(dir, { recursive: true });
    const started = Date.now();
    const texts = new Array(pages);
    let next = 1;
    let finished = 0;
    let stopped = false;

    async function worker()
    {
        while (!stopped && next <= pages)
        {
            const page = next++;
            texts[page - 1] = await readPage(pdf, dir, page);
            finished++;
            // Progress for the Files tab. No row updated means the file was removed: stop.
            const still = await knex(T("project_files")).where({ id: fileId, status: "reading" }).whereNull("delete_epoch").update({ ocr_page: finished });
            if (still !== 1) { stopped = true; }
        }
    }

    try
    {
        const workers = [];
        for (let i = 0; i < Math.min(WORKERS, pages); i++) { workers.push(worker()); }
        const results = await Promise.allSettled(workers);
        const bad = results.find((r) => r.status === "rejected");
        if (bad) { stopped = true; throw bad.reason; }
        if (stopped)
        {
            await fs.promises.rm(dir, { recursive: true, force: true });
            return;
        }
        // Form feeds between pages, as pdftotext gives them, so answers can name the page.
        const text = texts.map((t) => String(t || "").replace(/\f/g, "").trim()).join("\f").replace(/\u0000/g, "");
        if (text.replace(/[\s\f]/g, "").length < 200)
        {
            await fail(fileId, "No readable text was found on the pages of this PDF.");
        }
        else
        {
            await knex.transaction(async (trx) =>
            {
                await trx(T("project_files")).where({ id: fileId }).update({ status: "ready", error: null, text_content: text, token_estimate: files.estimateTokens(text), ocr_page: pages });
                await trx(T("file_chunks")).where({ file_id: fileId }).del();
                const chunks = files.chunk(text, true).map((c) => Object.assign({ file_id: fileId, project_id: row.project_id }, c));
                for (let i = 0; i < chunks.length; i += 200) { await trx(T("file_chunks")).insert(chunks.slice(i, i + 200)); }
            });
            logger.info({ file: fileId, pages: pages, seconds: Math.round((Date.now() - started) / 1000) }, "scanned pdf read");
        }
        await fs.promises.rm(dir, { recursive: true, force: true });
    }
    catch (err)
    {
        logger.error({ file: fileId, err: err.message }, "ocr failed");
        const missing = err.code === "ENOENT" || /not found|ENOENT/.test(String(err.message));
        await fail(fileId, missing ? "This scanned PDF could not be read: the page reader is not installed on the server." : "This scanned PDF could not be read. Remove it and upload it again, or tell the site administrator.");
    }
}

async function drain()
{
    if (running) { return; }
    running = true;
    try
    {
        while (queue.length)
        {
            const id = queue.shift();
            try { await readFile(id); }
            catch (err) { logger.error({ file: id, err: err.message }, "ocr job crashed"); }
        }
    }
    finally { running = false; }
}

// Adds a file to the line. One file is read at a time; the others wait their turn.
function enqueue(fileId)
{
    if (!queue.includes(fileId)) { queue.push(fileId); }
    drain();
}

// At boot: carry on with every file that was being read when the process stopped.
async function resume()
{
    const rows = await knex(T("project_files")).where({ status: "reading" }).whereNull("delete_epoch").orderBy("id").select("id");
    for (const r of rows) { enqueue(r.id); }
    if (rows.length) { logger.info({ files: rows.length }, "carrying on reading scanned pdfs"); }
}

module.exports = { enqueue, resume };
