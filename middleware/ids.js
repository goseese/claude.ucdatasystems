// Id checks for routes (from voltastc middleware/account.js). Postgres refuses to compare a UUID
// or integer column with text that is not one (22P02), which would end the request as a 500.
// Ids from URLs, queries and bodies are checked first, so a malformed id is the same plain 404
// as a missing row.
const { notFoundError } = require("./errors");

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v)
{
    return typeof v === "string" && GUID_RE.test(v);
}

// router.param handlers: router.param("uid", uidParam), router.param("id", intParam).
function uidParam(req, res, next, value)
{
    return isUuid(value) ? next() : next(notFoundError());
}

function intParam(req, res, next, value)
{
    return /^\d{1,9}$/.test(String(value)) ? next() : next(notFoundError());
}

module.exports = { GUID_RE, isUuid, uidParam, intParam };
