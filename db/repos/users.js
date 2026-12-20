const { knex, T, insertId } = require("../knex");

function findById(id)
{
    return knex(T("users")).where({ id: id }).first();
}

function findByUid(uid)
{
    return knex(T("users")).where({ uid: uid }).whereNull("delete_epoch").first();
}

// Users sign in with their email address (a citext column, so the match ignores case).
function findByLogin(login)
{
    return knex(T("users")).where("email", login).whereNull("delete_epoch").first();
}

function insert(row, trx)
{
    return (trx || knex)(T("users")).insert(row).returning("id").then((r) => insertId(r));
}

function update(id, patch, trx)
{
    return (trx || knex)(T("users")).where({ id: id }).update(patch);
}

module.exports = { findById, findByUid, findByLogin, insert, update };
