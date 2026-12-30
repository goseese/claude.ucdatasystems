// The only place that talks to the Anthropic API (official SDK, Messages API).
// The API key is the site setting ANTHROPIC_API_KEY (Administration > Settings > Claude), kept
// encrypted in the database; a key in .env of the same name wins. Usage is billed to that
// Console account. A Claude subscription or OAuth token must never be used here: Anthropic's
// terms do not allow one behind an app other people use (DECISIONS.md "API key, not a subscription").
const Anthropic = require("@anthropic-ai/sdk");
const settings = require("../config/settings");
const logger = require("../config/logger");
const modelPrices = require("./modelPrices");
const { knex, T, nowEpoch } = require("../db/knex");

// Models that cost more when one request's whole prompt, cached parts included, is over a size.
// Every price is multiplied (platform.claude.com/docs/en/about-claude/pricing, Dec 30 2026).
const LONG_PROMPT = { "claude-haiku-5-5": { over: 100000, times: 5 } };

const MAX_CONTINUES = 3;       // times one reply is carried on after Anthropic pauses it

let client = null;
let clientKey = null;

function apiKey()
{
    return String(settings.get("ANTHROPIC_API_KEY", "") || "").trim();
}

function configured()
{
    return apiKey().length > 0;
}

function getClient()
{
    const key = apiKey();
    if (!key) { return null; }
    if (!client || key !== clientKey)
    {
        client = new Anthropic({ apiKey: key });
        clientKey = key;
    }
    return client;
}

// Models offered in the model menu, in menu order.
function models()
{
    return knex(T("model_prices")).where({ hidden: false }).orderBy("sort_order").orderBy("display_name");
}

async function defaultModel()
{
    const list = await models();
    const wanted = settings.get("DEFAULT_MODEL", "");
    const found = list.find((m) => m.model_id === wanted) || list[0];
    return found ? found.model_id : wanted;
}

// Adds models the account can use that the table does not have yet (Models API), hidden, and fills
// in Anthropic's published prices for every model that has none. A price already there is never
// changed, and nothing is shown to people until a superuser ticks Shown. Returns
// { added, priced, unpriced } as lists of { model_id, display_name }, and priceError when the
// price page could not be read.
async function syncModels()
{
    const c = getClient();
    if (!c) { throw new Error("Add the Anthropic API key first (Settings, Claude)."); }
    const have = new Map((await knex(T("model_prices"))).map((r) => [r.model_id, r]));
    const noPrices = { input_usd: 0, output_usd: 0, cache_write_usd: 0, cache_read_usd: 0 };
    const result = { added: [], priced: [], unpriced: [], priceError: null };
    const blank = [];
    for await (const m of c.models.list({ limit: 100 }))
    {
        const name = (m.display_name || m.id).slice(0, 120);
        const row = have.get(m.id);
        if (!row)
        {
            await knex(T("model_prices")).insert({ model_id: m.id, display_name: name, hidden: true, sort_order: 500, updated_epoch: nowEpoch() });
            result.added.push({ model_id: m.id, display_name: name });
        }
        if (!row || Object.keys(noPrices).every((k) => Number(row[k]) === 0)) { blank.push({ model_id: m.id, display_name: name }); }
    }
    if (!blank.length) { return result; }

    let prices = new Map();
    try { prices = await modelPrices.published(); }
    catch (err)
    {
        result.priceError = String(err.message || err).slice(0, 200);
        logger.warn({ err: result.priceError }, "could not read model prices");
    }
    for (const m of blank)
    {
        const price = prices.get(modelPrices.nameKey(m.display_name));
        if (!price) { result.unpriced.push(m); continue; }
        // Only while the prices are still blank, in case someone typed them a moment ago.
        const filled = await knex(T("model_prices")).where({ model_id: m.model_id }).where(noPrices).update(Object.assign({ updated_epoch: nowEpoch() }, price));
        if (filled) { result.priced.push(m); }
    }
    return result;
}

// Dollars for one request's usage at a model's prices (per million tokens). A 1 hour cache write
// costs twice the input price; a 5 minute write the cache write price.
function cost(usage, price)
{
    if (!usage || !price) { return 0; }
    const created = usage.cache_creation || {};
    let write1h = Number(created.ephemeral_1h_input_tokens || 0);
    let write5m = created.ephemeral_5m_input_tokens !== undefined && created.ephemeral_5m_input_tokens !== null
        ? Number(created.ephemeral_5m_input_tokens)
        : Math.max(0, Number(usage.cache_creation_input_tokens || 0) - write1h);
    // While Claude opens links, more is written to the cache than the split above says: the SDK
    // keeps the split from the start of the reply and only updates the total.
    const more = Math.max(0, Number(usage.cache_creation_input_tokens || 0) - write1h - write5m);
    if (settings.get("CACHE_LONG", false)) { write1h += more; }
    else { write5m += more; }
    const dollars =
        Number(usage.input_tokens || 0) * Number(price.input_usd) +
        Number(usage.output_tokens || 0) * Number(price.output_usd) +
        write5m * Number(price.cache_write_usd) +
        write1h * Number(price.input_usd) * 2 +
        Number(usage.cache_read_input_tokens || 0) * Number(price.cache_read_usd);
    const long = LONG_PROMPT[price.model_id];
    const prompt = Number(usage.input_tokens || 0) + write5m + write1h + Number(usage.cache_read_input_tokens || 0);
    return dollars * (long && prompt > long.over ? long.times : 1) / 1000000;
}

// A sentence for the person in the chat. Never includes the API's own wording, which can name
// the account or its limits; that goes to the log and to superusers (detail).
function explain(err)
{
    const detail = (err && err.status ? err.status + " " : "") + (err && err.message ? err.message : String(err));
    let message = "Claude could not answer just now. Please try again in a minute.";
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) { message = "This site is not connected to Claude right now. The site administrator has been told."; }
    else if (err instanceof Anthropic.RateLimitError) { message = "Claude is busy right now. Please try again in a minute."; }
    else if (err instanceof Anthropic.BadRequestError) { message = "Claude could not read this conversation. It may be too long, or a file may be too large. Try a new chat."; }
    else if (err instanceof Anthropic.NotFoundError) { message = "The model picked for this chat is not available. Pick another model at the top of the chat."; }
    return { message: message, detail: detail.slice(0, 480) };
}

// Models that take adaptive thinking with a readable summary. Older ones (Haiku 4.5, the 4.5 and
// 3.x families) reject it, so they are asked without the thinking setting.
function showsThinking(model)
{
    return !/haiku-4|sonnet-4-5|opus-4-5|opus-4-1|opus-4-0|sonnet-4-0|-3-/.test(String(model));
}

// Two usage reports added up, for a reply that took more than one request.
function addUsage(a, b)
{
    if (!a) { return b; }
    const sum = (x, y) => Number(x || 0) + Number(y || 0);
    const ca = a.cache_creation || {};
    const cb = b.cache_creation || {};
    return {
        input_tokens: sum(a.input_tokens, b.input_tokens),
        output_tokens: sum(a.output_tokens, b.output_tokens),
        cache_creation_input_tokens: sum(a.cache_creation_input_tokens, b.cache_creation_input_tokens),
        cache_read_input_tokens: sum(a.cache_read_input_tokens, b.cache_read_input_tokens),
        cache_creation:
        {
            ephemeral_5m_input_tokens: sum(ca.ephemeral_5m_input_tokens, cb.ephemeral_5m_input_tokens),
            ephemeral_1h_input_tokens: sum(ca.ephemeral_1h_input_tokens, cb.ephemeral_1h_input_tokens)
        }
    };
}

// What to send to carry on a reply that stopped before it was finished, or null when it is
// finished. Anthropic pauses a long turn (pause_turn), and stops before opening a link when Claude
// called one of the site's own tools at the same moment; that call needs an answer first.
function continuation(message)
{
    const more = [{ role: "assistant", content: message.content }];
    if (message.stop_reason === "pause_turn") { return more; }
    if (message.stop_reason !== "tool_use") { return null; }
    const finished = new Set(message.content.filter((b) => b.type === "web_fetch_tool_result").map((b) => b.tool_use_id));
    if (!message.content.some((b) => b.type === "server_tool_use" && !finished.has(b.id))) { return null; }
    const calls = message.content.filter((b) => b.type === "tool_use");
    more.push({ role: "user", content: calls.map((b) => ({ type: "tool_result", tool_use_id: b.id, content: "Shown to the person." })) });
    return more;
}

// Streams one reply. on.text(piece) gets each piece of the answer, on.thinking(piece) each piece
// of Claude's own summary of its thinking, on.started() fires when Claude begins. Returns the
// final message (content, usage, stop_reason). Thinking stays adaptive (the model decides how
// much); display "summarized" only makes it visible, so people see progress while they wait.
// on.opening(url) and on.opened(url, title, errorCode) tell when Claude opens a web link.
// The result's `text` is the answer exactly as it was streamed; only that is stored. A reply that
// took more than one request comes back as one, with the usage added up; `usages` has the usage of
// each request, because cost() prices them one by one.
async function reply(params, on)
{
    const c = getClient();
    if (!c) { const e = new Error("no API key"); e.noKey = true; throw e; }
    const safe = (fn, arg) => { try { if (fn) { fn(arg); } } catch (err) { logger.warn({ err: err.message }, "stream write failed"); } };
    const request =
    {
        model: params.model,
        max_tokens: Number(settings.get("MAX_OUTPUT_TOKENS", 16000)),
        system: params.system,
        messages: params.messages,
        // Caches the conversation so far; the project's files have their own breakpoint (services/context.js).
        cache_control: params.cacheControl
    };
    if (showsThinking(params.model)) { request.thinking = { type: "adaptive", display: "summarized" }; }
    if (params.tools && params.tools.length) { request.tools = params.tools; }
    const links = new Map();
    const result = { content: [], usage: null, usages: [], stop_reason: null, text: "" };
    let gap = false;       // a link was opened since the last text, so the next text is a new paragraph
    const block = (b) =>
    {
        if (b.type === "server_tool_use" && b.name === "web_fetch")
        {
            gap = true;
            links.set(b.id, String((b.input && b.input.url) || ""));
            safe(() => on.opening(links.get(b.id)));
        }
        else if (b.type === "web_fetch_tool_result")
        {
            gap = true;
            const got = b.content || {};
            const title = got.content && got.content.title ? String(got.content.title) : "";
            safe(() => on.opened(links.get(b.tool_use_id) || got.url || "", title, got.type === "web_fetch_result" ? null : got.error_code || "unknown"));
        }
    };
    for (let round = 0; ; round++)
    {
        let message;
        try
        {
            const stream = c.messages.stream(request);
            if (round === 0) { stream.on("connect", () => safe(on.started)); }
            stream.on("thinking", (delta) => safe(on.thinking, delta));
            stream.on("text", (delta) =>
            {
                const piece = (gap && result.text ? "\n\n" : "") + delta;
                gap = false;
                result.text += piece;
                safe(on.text, piece);
            });
            stream.on("contentBlock", block);
            message = await stream.finalMessage();
        }
        catch (err)
        {
            // What came before was answered and billed, so it is kept and counted, not thrown away.
            if (round === 0) { throw err; }
            logger.error({ model: params.model, err: explain(err).detail }, "claude could not carry on with a reply");
            result.stop_reason = "pause_turn";
            return result;
        }
        result.content = result.content.concat(message.content);
        result.usage = addUsage(result.usage, message.usage);
        result.usages.push(message.usage);
        result.stop_reason = message.stop_reason;
        const more = continuation(message);
        if (!more) { return result; }
        if (round === MAX_CONTINUES) { result.stop_reason = "pause_turn"; return result; }
        // The tools stay exactly the same: changing them would make Claude's earlier thinking invalid.
        request.messages = request.messages.concat(more);
    }
}

module.exports = { configured, models, defaultModel, syncModels, cost, explain, reply };
