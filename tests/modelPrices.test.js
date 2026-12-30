const test = require("node:test");
const assert = require("node:assert");
const { parse, nameKey } = require("../services/modelPrices");

const HEAD = "| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n| :---- | :---- | :---- | :---- | :---- | :---- |\n";

test("reads prices past footnotes and notes in brackets", () =>
{
    const prices = parse("# Pricing\n\n" + HEAD +
        "| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |\n" +
        "| Claude Opus 4 ([retired, except on X (Y)](https://example.com/a)) | $15 / MTok | $18.75 / MTok | $30 / MTok | $1.50 / MTok | $75 / MTok |\n" +
        "\n| Model | Batch input | Batch output |\n| --- | --- | --- |\n| Claude Opus 5.6 | $2 / MTok | $10 / MTok |\n");
    assert.deepStrictEqual(prices.get(nameKey("Claude Opus 5.6")), { input_usd: 4, output_usd: 20, cache_write_usd: 5, cache_read_usd: 0.2 });
    assert.strictEqual(prices.get("claude opus 4").input_usd, 15);
    assert.strictEqual(prices.size, 2);
});

test("a model with two prices, or a price it cannot read, is left blank", () =>
{
    const prices = parse(HEAD +
        "| Claude Haiku 5.5 (up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |\n" +
        "| Claude Haiku 5.5 (over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |\n" +
        "| Claude New 6 | from $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |\n");
    assert.strictEqual(prices.get("claude haiku 5.5"), null);
    assert.strictEqual(prices.get("claude new 6"), null);
});

test("a page without the table is an error", () =>
{
    assert.throws(() => parse("<html></html>"), /has changed/);
});
