// The only place that talks to the Anthropic API (official SDK, Messages API).
// The API key is the site setting ANTHROPIC_API_KEY (Administration > Settings > Claude), kept
// encrypted in the database; a key in .env of the same name wins. Usage is billed to that
// Console account. A Claude subscription or OAuth token must never be used here: Anthropic's
// terms do not allow one behind an app other people use (DECISIONS.md "API key, not a subscription").
const Anthropic = require("@anthropic-ai/sdk");
const settings = require("../config/settings");
const logger = require("../config/logger");
const { knex, T, nowEpoch } = require("../db/knex");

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

// Adds models the account can use that the table does not have yet (Models API). New rows start
// hidden with no prices, so nothing is offered before a superuser has priced it.
async function syncModels()
{
    const c = getClient();
    if (!c) { throw new Error("Add the Anthropic API key first (Settings, Claude)."); }
    const have = new Set((await knex(T("model_prices")).select("model_id")).map((r) => r.model_id));
    let added = 0;
    for await (const m of c.models.list({ limit: 100 }))
    {
        if (have.has(m.id)) { continue; }
        await knex(T("model_prices")).insert({ model_id: m.id, display_name: (m.display_name || m.id).slice(0, 120), hidden: true, sort_order: 500, updated_epoch: nowEpoch() });
        added++;
    }
    return added;
}

// Dollars for one reply's usage at a model's prices (per million tokens). A 1 hour cache write
// costs twice the input price; a 5 minute write the cache write price.
function cost(usage, price)
{
    if (!usage || !price) { return 0; }
    const created = usage.cache_creation || {};
    const write1h = Number(created.ephemeral_1h_input_tokens || 0);
    const write5m = created.ephemeral_5m_input_tokens !== undefined && created.ephemeral_5m_input_tokens !== null
        ? Number(created.ephemeral_5m_input_tokens)
        : Math.max(0, Number(usage.cache_creation_input_tokens || 0) - write1h);
    const dollars =
        Number(usage.input_tokens || 0) * Number(price.input_usd) +
        Number(usage.output_tokens || 0) * Number(price.output_usd) +
        write5m * Number(price.cache_write_usd) +
        write1h * Number(price.input_usd) * 2 +
        Number(usage.cache_read_input_tokens || 0) * Number(price.cache_read_usd);
    return dollars / 1000000;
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

// Streams one reply. on.text(piece) gets each piece of the answer, on.thinking(piece) each piece
// of Claude's own summary of its thinking, on.started() fires when Claude begins. Returns the
// final message (content, usage, stop_reason). Thinking stays adaptive (the model decides how
// much); display "summarized" only makes it visible, so people see progress while they wait.
// Only the text of the answer is stored.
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
    const stream = c.messages.stream(request);
    stream.on("connect", () => safe(on.started));
    stream.on("thinking", (delta) => safe(on.thinking, delta));
    stream.on("text", (delta) => safe(on.text, delta));
    return stream.finalMessage();
}

module.exports = { configured, models, defaultModel, syncModels, cost, explain, reply };
