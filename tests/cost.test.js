const test = require("node:test");
const assert = require("node:assert");
// Only so the config loads; nothing connects to a database here.
for (const k of ["SESSION_SECRET", "SETTINGS_KEY", "DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"]) { process.env[k] = process.env[k] || "0".repeat(64); }
const { cost } = require("../services/claude");

const HAIKU = { model_id: "claude-haiku-5-5", input_usd: "0.1000", output_usd: "0.5000", cache_write_usd: "0.1250", cache_read_usd: "0.0100" };
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " is not " + b);

test("Haiku 5.5 costs the lower price up to 100,000 prompt tokens", () =>
{
    near(cost({ input_tokens: 100000, output_tokens: 1000 }, HAIKU), 0.0105);
});

test("Haiku 5.5 costs the higher prices above that, counting cached tokens", () =>
{
    const usage = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 90000, cache_creation_input_tokens: 20000, cache_creation: { ephemeral_5m_input_tokens: 10000, ephemeral_1h_input_tokens: 10000 } };
    near(cost(usage, HAIKU), (1000 * 0.5 + 1000 * 2.5 + 90000 * 0.05 + 10000 * 0.625 + 10000 * 1) / 1000000);
});

test("other models cost the same at any size", () =>
{
    near(cost({ input_tokens: 200000, output_tokens: 0 }, { model_id: "claude-opus-5-6", input_usd: 4, output_usd: 20, cache_write_usd: 5, cache_read_usd: 0.2 }), 0.8);
});
