// Ordered, idempotent seeds.
const list =
[
    require("./0001_site_settings"),
    require("./0002_superadmin"),
    require("./0003_model_prices")
];

async function run(log)
{
    for (const seed of list)
    {
        await seed.run(log);
    }
}

module.exports = { run };
