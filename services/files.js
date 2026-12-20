// Uploaded files: where they are stored, what kind each is, and the text pulled out of it.
//   text  : source code, notes, CSV, JSON and the like, read as UTF-8
//   pdf   : text from pdftotext (poppler-utils), one form feed per page; a PDF with no text layer
//           (a scan) is sent to Claude as the PDF itself when it is small enough (send_native)
//   image : png, jpg, gif, webp, sent to Claude as an image
// A zip is unpacked and each supported file inside becomes its own file.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const AdmZip = require("adm-zip");
const multer = require("multer");
const env = require("../config/env");
const settings = require("../config/settings");

const TEXT_EXT = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "js", "mjs", "cjs", "ts", "tsx", "jsx", "html", "htm", "css", "scss", "py", "c", "cpp", "cc", "h", "hpp", "ino", "sql", "xml", "yaml", "yml", "ini", "cfg", "conf", "toml", "env", "sh", "bash", "bat", "ps1", "php", "rb", "go", "rs", "java", "kt", "cs", "swift", "ejs", "log", "tex", "rtf", "svg", "vue", "lua", "pl", "r", "m", "asm", "s", "ld", "cmake", "mk", "gradle", "properties"]);
const TEXT_NAMES = new Set(["makefile", "dockerfile", "readme", "license", "changelog"]);
const IMAGE_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const MAX_TEXT_BYTES = 5 * 1024 * 1024;        // one text file
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;       // the API's limit for one image
const MAX_NATIVE_PDF_BYTES = 20 * 1024 * 1024; // a scanned PDF sent as is
const MAX_NATIVE_PDF_PAGES = 100;
const ZIP_MAX_ENTRIES = 2000;
const ZIP_MAX_BYTES = 1024 * 1024 * 1024;      // unpacked

function extOf(name)
{
    const base = path.basename(String(name)).toLowerCase();
    const i = base.lastIndexOf(".");
    return i > 0 ? base.slice(i + 1) : "";
}

// text | pdf | image | zip | null (not supported).
function kindOf(name)
{
    const ext = extOf(name);
    const base = path.basename(String(name)).toLowerCase();
    if (ext === "pdf") { return "pdf"; }
    if (ext === "zip") { return "zip"; }
    if (IMAGE_MIME[ext]) { return "image"; }
    if (TEXT_EXT.has(ext) || TEXT_NAMES.has(base) || (base.startsWith(".") && TEXT_EXT.has(base.slice(1)))) { return "text"; }
    return null;
}

function mimeOf(name, kind)
{
    if (kind === "pdf") { return "application/pdf"; }
    if (kind === "image") { return IMAGE_MIME[extOf(name)]; }
    return "text/plain";
}

// Roughly 3.5 characters per token for English text and code. Used only to decide whether a
// project fits the context budget; the real count comes back from the API with each reply.
function estimateTokens(text)
{
    return Math.ceil(String(text || "").length / 3.5);
}

function run(cmd, args, timeoutMs)
{
    return new Promise((resolve, reject) =>
    {
        execFile(cmd, args, { timeout: timeoutMs || 120000, maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }, (err, stdout) =>
        {
            if (err) { return reject(err); }
            resolve(stdout);
        });
    });
}

async function pdfPages(file)
{
    try
    {
        const out = await run("pdfinfo", [file], 30000);
        const m = /^Pages:\s+(\d+)/m.exec(out);
        return m ? Number(m[1]) : null;
    }
    catch (err) { return null; }
}

// Reads one stored file. Returns { kind, mime, text, pages, sendNative, error }.
async function extract(file, name, size, allowOcr)
{
    const kind = kindOf(name);
    const out = { kind: kind, mime: mimeOf(name, kind), text: null, pages: null, sendNative: false, needsOcr: false, error: null };
    try
    {
        if (kind === "text")
        {
            if (size > MAX_TEXT_BYTES) { out.error = "Text file is larger than 5 MB."; return out; }
            const buf = await fs.promises.readFile(file);
            if (buf.subarray(0, 8000).includes(0)) { out.error = "This does not look like a text file."; return out; }
            out.text = buf.toString("utf8");
        }
        else if (kind === "pdf")
        {
            out.pages = await pdfPages(file);
            const text = await run("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"], 300000);
            if (text.replace(/\s/g, "").length >= 200)
            {
                out.text = text;
            }
            else if (size <= MAX_NATIVE_PDF_BYTES && (out.pages === null || out.pages <= MAX_NATIVE_PDF_PAGES))
            {
                out.sendNative = true;      // a scan: Claude reads the pages as images
            }
            else if (allowOcr && out.pages)
            {
                out.needsOcr = true;        // a large scan: its pages are read in the background (services/ocr.js)
            }
            else
            {
                out.error = "This PDF has no text to read (it looks scanned) and is too large to send as pictures. Add it to a project instead: large scanned manuals are read there.";
            }
        }
        else if (kind === "image")
        {
            if (size > MAX_IMAGE_BYTES) { out.error = "Image is larger than 5 MB."; }
        }
        else
        {
            out.error = "This type of file is not supported.";
        }
    }
    catch (err)
    {
        out.error = ("Could not read the file: " + err.message).slice(0, 290);
    }
    return out;
}

// Splits text into pieces of about `size` characters on paragraph breaks, keeping PDF page
// numbers (pages are separated by form feeds). Returns [{ seq, page_from, page_to, content }].
function chunk(text, isPdf, size)
{
    const target = size || 3500;
    const out = [];
    let cur = "";
    let from = null;
    let to = null;
    const flush = () =>
    {
        if (cur.trim()) { out.push({ seq: out.length, page_from: from, page_to: to, content: cur.trim() }); }
        cur = ""; from = null; to = null;
    };
    const pages = isPdf ? String(text).split("\f") : [String(text)];
    pages.forEach((pageText, i) =>
    {
        const page = isPdf ? i + 1 : null;
        for (const para of pageText.split(/\n\s*\n/))
        {
            let rest = para;
            while (rest.length > 0)
            {
                const piece = rest.slice(0, target);
                rest = rest.slice(target);
                if (cur.length + piece.length > target && cur.length > 0) { flush(); }
                if (from === null) { from = page; }
                to = page;
                cur += (cur ? "\n\n" : "") + piece;
            }
        }
    });
    flush();
    return out;
}

function newStorageName(folder, name)
{
    const ext = extOf(name);
    return path.join(folder, crypto.randomUUID() + (ext ? "." + ext : ""));
}

function absolute(storagePath)
{
    const full = path.resolve(env.uploadDir, storagePath);
    if (!full.startsWith(path.resolve(env.uploadDir) + path.sep)) { throw new Error("bad storage path"); }
    return full;
}

// Moves an uploaded temp file into its folder. Returns the storage path (relative to UPLOAD_DIR).
async function store(tmpFile, folder, name)
{
    const rel = newStorageName(folder, name);
    const full = absolute(rel);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    try { await fs.promises.rename(tmpFile, full); }
    catch (err) { await fs.promises.copyFile(tmpFile, full); await fs.promises.unlink(tmpFile).catch(() => {}); }
    return rel;
}

async function storeBuffer(buf, folder, name)
{
    const rel = newStorageName(folder, name);
    const full = absolute(rel);
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, buf);
    return rel;
}

function remove(storagePath)
{
    return fs.promises.unlink(absolute(storagePath)).catch(() => {});
}

// The supported files inside a zip, as [{ name, size, read() }], and how many entries were left
// out. read() unpacks that one file, so a large zip is never held unpacked in memory all at once.
// Names keep their folder path. Entries that are folders, links, hidden, unsupported, or would
// climb out of the folder are skipped.
function unzip(zipFile)
{
    const zip = new AdmZip(zipFile);
    const entries = zip.getEntries();
    if (entries.length > ZIP_MAX_ENTRIES) { throw new Error("The zip has more than " + ZIP_MAX_ENTRIES + " entries."); }
    const files = [];
    let skipped = 0;
    let total = 0;
    for (const e of entries)
    {
        if (e.isDirectory) { continue; }
        const name = e.entryName.replace(/\\/g, "/");
        const parts = name.split("/");
        const hidden = parts.some((p) => p === "__MACOSX" || p === ".git" || p === "node_modules" || p === ".DS_Store");
        const unsafe = name.startsWith("/") || parts.includes("..") || /^[A-Za-z]:/.test(name);
        const kind = kindOf(name);
        // Unix mode in the high 16 bits of attr; 0120000 is a symbolic link.
        const isLink = ((e.header.attr >>> 16) & 0o170000) === 0o120000;
        if (hidden || unsafe || isLink || !kind || kind === "zip") { skipped++; continue; }
        total += e.header.size;
        if (total > ZIP_MAX_BYTES) { throw new Error("The zip unpacks to more than " + Math.round(ZIP_MAX_BYTES / 1048576) + " MB."); }
        files.push({ name: name.slice(0, 390), size: e.header.size, read: () => e.getData() });
    }
    return { files: files, skipped: skipped };
}

// multer for one request: files land in UPLOAD_DIR/tmp, capped at the site's upload limit.
function uploader(maxFiles)
{
    const tmp = path.join(env.uploadDir, "tmp");
    fs.mkdirSync(tmp, { recursive: true });
    return multer(
    {
        dest: tmp,
        limits: { fileSize: Number(settings.get("MAX_UPLOAD_MB", 200)) * 1024 * 1024, files: maxFiles || 20 }
    });
}

// multer reads the file name as latin1; browsers send UTF-8.
function originalName(f)
{
    return Buffer.from(f.originalname, "latin1").toString("utf8").replace(/[\x00-\x1f]/g, "").slice(0, 390) || "file";
}

module.exports = { kindOf, mimeOf, extract, chunk, estimateTokens, store, storeBuffer, remove, absolute, unzip, uploader, originalName, MAX_IMAGE_BYTES };
