/**
 * Whether a `query` is a full SoQL statement or a search phrase that begins with "select" (#116).
 *
 * A text is a phrase only when it cannot be a statement, so one that can be read either way, such
 * as "select boro" or "select boards and commissions", is a statement. Two things settle it:
 *
 * - "select" runs on into a longer word: "selective enforcement".
 * - The two words after "select" stand side by side, and the second is not one SoQL takes there:
 *   "select committee hearings". A SoQL alias needs AS, so no statement opens that way.
 *
 * READ 2026-12-22 from a public portal's own parser: after a bare column it expects `|>`, UNION,
 * INTERSECT, MINUS, LIMIT, OFFSET, ORDER BY, SEARCH, HAVING, GROUP BY, WHERE, LEFT, RIGHT, FULL,
 * JOIN, FROM, a comma or AS, besides the operators.
 *
 * A text that opens like a phrase and goes on like a statement (`SELECT cuisine description WHERE
 * …`) is sent as a statement, so that the portal can say what is wrong with it.
 */
const WORD = String.raw`[\p{L}\p{N}_]+(?:[-'’.&/][\p{L}\p{N}_]+)*`;

/** What SoQL takes after a bare column, each with as much of what follows it as it needs. */
const TAKEN_AFTER_A_COLUMN = [
  String.raw`(?:AS|FROM|WHERE|HAVING|AND|OR)\b`,
  String.raw`(?:GROUP|ORDER)\s+BY\b`,
  String.raw`SEARCH\s*['"]`,
  String.raw`(?:LIMIT|OFFSET)\s+\d`,
  String.raw`IS\s+(?:NOT\s+)?NULL\b`,
  String.raw`(?:NOT\s+)?(?:IN\s*\(|(?:LIKE|BETWEEN)\b)`,
  String.raw`(?:(?:LEFT|RIGHT|FULL)\s+(?:OUTER\s+)?|INNER\s+)?JOIN\b`,
  String.raw`(?:UNION|INTERSECT|MINUS)\s+(?:ALL\s+)?(?:SELECT\b|\()`
].join('|');

const RUNS_ON = /^\s*select[\p{L}\p{N}_]/iu;
const OPENS_LIKE_A_PHRASE = new RegExp(
  String.raw`^\s*select(?:\s+|-)(?!(?:DISTINCT|NOT|CASE\s+(?:\S+\s+)?WHEN)\s)${WORD}\s+(?!${TAKEN_AFTER_A_COLUMN})[\p{L}\p{N}_]`,
  'iu'
);
/** Signs of a statement anywhere in the text: an operator, a call, a comment or a clause. */
const GOES_ON_LIKE_A_STATEMENT =
  /[*=<>@|`]|\w\(|--|\b(?:WHERE|HAVING|(?:GROUP|ORDER)\s+BY|(?:LIMIT|OFFSET)\s+\d)/i;

export function isSoqlStatement(text: string): boolean {
  if (!/^\s*select/i.test(text) || RUNS_ON.test(text)) return false;
  return !OPENS_LIKE_A_PHRASE.test(text) || GOES_ON_LIKE_A_STATEMENT.test(text);
}
