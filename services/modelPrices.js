// Prices from Anthropic's published price page. The Models API does not give prices, so the first
// table of the page's Markdown version is read. Anything that does not look exactly as expected is
// left out rather than guessed: a wrong price would throw off costs and spending limits.
const PRICES_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md";

const COLUMNS =
{
    input_usd: "base input tokens",
    output_usd: "output tokens",
    cache_write_usd: "5m cache writes",
    cache_read_usd: "cache hits and refreshes"
};

function cells(line)
{
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function nameKey(name)
{
    return String(name).trim().toLowerCase();
}

// "$0.20 / MTok<sup>1</sup>" is 0.2. Anything else is null.
function dollars(cell)
{
    const m = /^\$(\d+(?:\.\d+)?) \/ MTok(?:<sup>[\d, ]+<\/sup>)?$/.exec(cell || "");
    return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

// Map of model name (lower case) to its prices per million tokens, or to null when the page has no
// single clear price for it, such as a model priced by the length of the prompt.
function parse(markdown)
{
    const lines = String(markdown).split(/\r?\n/);
    const wanted = ["model"].concat(Object.values(COLUMNS));
    const start = lines.findIndex((l) => l.trim().startsWith("|") && wanted.every((w) => cells(l.toLowerCase()).includes(w)));
    if (start < 0) { throw new Error("Anthropic's price page has changed and could not be read"); }
    const header = cells(lines[start].toLowerCase());
    const prices = new Map();
    for (let i = start + 2; i < lines.length && lines[i].trim().startsWith("|"); i++)
    {
        const row = cells(lines[i]);
        // A note in brackets after the name ("limited availability") is not part of the name.
        const key = nameKey(row[header.indexOf("model")].replace(/\s*\(.*$/, ""));
        const found = {};
        for (const [field, title] of Object.entries(COLUMNS)) { found[field] = dollars(row[header.indexOf(title)]); }
        const clear = row.length === header.length && !Object.values(found).includes(null);
        prices.set(key, clear && !prices.has(key) ? found : null);
    }
    return prices;
}

async function published()
{
    const res = await fetch(PRICES_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) { throw new Error("Anthropic's price page answered " + res.status); }
    return parse(await res.text());
}

module.exports = { published, parse, nameKey };
