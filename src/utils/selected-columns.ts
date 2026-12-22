/**
 * The columns a query selects, kept apart from the system fields a portal adds (#112).
 *
 * A portal answers a query with its system fields (`:id`, `:version`, `:created_at`,
 * `:updated_at`, `:@computed_region_*`) beside the columns the query selected. They are taken off
 * the rows here, unless the select names one as an item of its own, as in `SELECT :id, borough`.
 * In `:updated_at AS seen` the column is `seen`.
 *
 * The select list is read, not parsed in full. A wildcard, or a list this cannot read with
 * confidence, leaves every row as the portal sent it, so a column is never dropped on a guess. The
 * lists it does not read include: a statement with a comment, an open quote or parenthesis, a
 * backslash in a double-quoted string, UNION, INTERSECT or MINUS, a hint or DISTINCT ON; an empty
 * item, or a keyword used as a name; and an item with no alias that has a system field outside a
 * function's parentheses (`:id || 'x'`, `(:id)`) or reached through a join (`@a.:id`), since the
 * name the portal gives that column is not known here.
 */

/** Stands for every character inside parentheses, quotes and backticks. */
const HIDDEN = '#';

/** `text` with what is inside its parentheses, quotes and backticks hidden, at the same length. */
export function hideNested(text: string): string | undefined {
  let shown = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') return undefined;
      const closes = ch === quote;
      if (closes) quote = '';
      shown += closes && depth === 0 ? ch : HIDDEN;
      continue;
    }
    if (text.startsWith('--', i) || text.startsWith('/*', i)) return undefined;
    if (ch === ')') depth -= 1;
    if (depth < 0) return undefined;
    shown += depth === 0 ? ch : HIDDEN;
    if (ch === '(') depth += 1;
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
  }
  return quote || depth > 0 ? undefined : shown;
}

const SET_OPERATOR = /\b(UNION|INTERSECT|MINUS)\b/i;
const AFTER_THE_LIST =
  /\b(FROM|((LEFT|RIGHT|FULL)\s+(OUTER\s+)?|INNER\s+)?JOIN|WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|SEARCH|LIMIT|OFFSET)\b/i;

/** The system fields the last stage's select names, or undefined to leave the rows as they are. */
function systemFieldsNamed(statement: string): Set<string> | undefined {
  const shown = hideNested(statement);
  if (shown === undefined || SET_OPERATOR.test(shown)) return undefined;

  const stage = shown.lastIndexOf('|>') < 0 ? 0 : shown.lastIndexOf('|>') + 2;
  const opening = /^\s*SELECT\b(\s*DISTINCT\b)?/i.exec(shown.slice(stage));
  if (!opening || /^\s*(ON|HINT)\s*\(/i.test(shown.slice(stage + opening[0].length))) return undefined;

  const start = stage + opening[0].length;
  const length = shown.slice(start).search(AFTER_THE_LIST);
  const end = length < 0 ? shown.length : start + length;

  const named = new Set<string>();
  let at = start;
  for (const part of shown.slice(start, end).split(',')) {
    const name = systemFieldOf(statement.slice(at, at + part.length).trim(), part.trim());
    if (name === undefined) return undefined;
    if (name) named.add(name.toLowerCase());
    at += part.length + 1;
  }
  return named;
}

/** The system field an item names, '' when it names none, undefined when that cannot be told. */
function systemFieldOf(item: string, shown: string): string | undefined {
  if (/(^|[.:])\*/.test(shown)) return undefined;
  // An empty item, or one that stops short: a word read as the end of the list was a name in it.
  if (!/[\w)'"`]$/.test(shown) || /\bAS$/i.test(shown)) return undefined;

  const alias = /\bAS\s+(\S+)$/i.exec(shown);
  const name = (alias ? item.slice(-alias[1].length) : item).replace(/^`([^`]*)`$/, '$1');
  if (/^:@?\w+$/.test(name)) return name;
  if (alias) return /^\w/.test(name) ? '' : undefined;

  // No alias: the portal names the column after the expression, from its first word on.
  const systemFieldInTheOpen = /(^|[^:]):[@\w`]/.test(shown);
  const opensOnOne = /^[^\w']/.test(item) && item.includes(':');
  return systemFieldInTheOpen || opensOnOne ? undefined : '';
}

/** `rows` with the system fields `statement` did not select taken off. */
export function onlySelectedColumns(rows: Record<string, unknown>[], statement: string): Record<string, unknown>[] {
  const named = systemFieldsNamed(statement);
  if (!named) return rows;
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith(':') || named.has(key.toLowerCase()))));
}
