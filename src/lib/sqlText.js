/**
 * SQL text that can't be a fixed string in the code: a table or column name the code picks, or a piece of SQL it picks
 * (a lock clause, a list of statuses). Values always go as parameters ($1, $2, ...); these two are for what can't.
 *
 * Each takes only what is in the caller's own fixed list (an array, a Set, or an object's values), and throws on
 * anything else, so nothing from outside the code can become SQL, whatever a bug passes it. Semgrep's
 * rektbull-sql-text-through-guard rule (.semgrep/rektbull.yml) refuses a query whose text takes a variable any other
 * way; the request-into-sql rule separately refuses a request's value anywhere in a query's text.
 */
const NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/; // a plain name, optionally schema-qualified: nothing to quote

function listed(allowed, x) {
  if (allowed instanceof Set) return allowed.has(x);
  if (Array.isArray(allowed)) return allowed.includes(x);
  if (allowed && typeof allowed === 'object') return Object.values(allowed).includes(x);
  throw new TypeError('sqlText: the allowed list must be an array, a Set or an object');
}

/** A table or column name, one of `allowed`, and a plain lowercase name (nothing that needs quoting). */
function ident(name, allowed) {
  if (typeof name !== 'string' || !NAME.test(name) || !listed(allowed, name)) {
    throw new Error(`sqlText: not an allowed SQL name: ${JSON.stringify(String(name).slice(0, 64))}`);
  }
  return name;
}

/** A piece of SQL the code chose, exactly one of `allowed` (the caller's own constants). */
function fixed(text, allowed) {
  if (typeof text !== 'string' || !listed(allowed, text)) throw new Error('sqlText: not one of the allowed pieces of SQL');
  return text;
}

module.exports = { ident, fixed };
