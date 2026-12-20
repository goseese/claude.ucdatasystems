// Starting models and prices (US dollars per million tokens), from
// https://platform.claude.com/docs/en/about-claude/pricing on Dec 20 2026. Inserted only when the
// model is missing, so prices edited on Administration > Models are never overwritten.
const { knex, T, nowEpoch } = require("../db/knex");

const MODELS =
[
    { model_id: "claude-fable-5-2", display_name: "Claude Fable 5.2", input_usd: 8, output_usd: 40, cache_write_usd: 10, cache_read_usd: 0.2, sort_order: 10 },
    { model_id: "claude-opus-5-5", display_name: "Claude Opus 5.5", input_usd: 4, output_usd: 20, cache_write_usd: 5, cache_read_usd: 0.2, sort_order: 20 },
    { model_id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", input_usd: 2, output_usd: 10, cache_write_usd: 2.5, cache_read_usd: 0.1, sort_order: 30 },
    { model_id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", input_usd: 0.1, output_usd: 0.5, cache_write_usd: 0.125, cache_read_usd: 0.01, sort_order: 40 }
];

async function run(log)
{
    for (const m of MODELS)
    {
        const existing = await knex(T("model_prices")).where({ model_id: m.model_id }).first();
        if (existing) { continue; }
        await knex(T("model_prices")).insert(Object.assign({ updated_epoch: nowEpoch() }, m));
        if (log) { log.info({ model: m.model_id }, "seeded model"); }
    }
}

module.exports = { run };
