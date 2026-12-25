/**
 * Whether a SoQL statement returns the rows that match it, or rows it makes out of them (#119).
 *
 * READ 2026-12-22 from a public portal: `sum(score) OVER ()` answers one row for each row that
 * matches, and so does `count(*) FILTER (WHERE …) OVER ()`; `round(sum(score), 0)` answers one row
 * in all, and so does `count(*) OVER (), sum(score)`.
 */

/** Text that is not code: quoted text, names in backticks, comments. One left open runs to the end. */
export const NOT_CODE = /'[^']*(?:'|$)|"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|`[^`]*(?:`|$)|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
const AGGREGATE_CALL = /\b(?:COUNT|SUM|AVG|MIN|MAX|MEDIAN|STDDEV_(?:POP|SAMP)|REGR_\w+|EXTENT)\s*\(/gi;
/** Read after a digit too (`1=1UNION`), as the portal reads it. */
export const SET_OPERATOR = /(?<![A-Za-z_])(?:UNION|INTERSECT|MINUS)\b/i;

interface Code {
  /** The statement at the same length, with what is not its own code blanked: a subquery included. */
  text: string;
  /** Where the parenthesis opened at each index closes. */
  closes: Map<number, number>;
}

function readCode(statement: string): Code {
  const bare = statement.replace(NOT_CODE, (hidden) => ' '.repeat(hidden.length));
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === '(') open.push(i);
    const opened = bare[i] === ')' ? open.pop() : undefined;
    if (opened !== undefined) closes.set(opened, i);
  }
  let text = '';
  for (const { index } of bare.matchAll(/\(\s*SELECT\b/gi)) {
    if (index < text.length) continue;
    const end = closes.get(index) ?? bare.length;
    text += bare.slice(text.length, index + 1) + ' '.repeat(end - index - 1);
  }
  return { text: text + bare.slice(text.length), closes };
}

/** Whether `code` calls an aggregate that is not a window function (`… OVER (…)`). */
function aggregates({ text, closes }: Code): boolean {
  for (const call of text.matchAll(AGGREGATE_CALL)) {
    let close = closes.get(call.index + call[0].length - 1);
    if (close === undefined) return true;
    const filter = /\s*FILTER\s*\(/iy;
    filter.lastIndex = close + 1;
    if (filter.test(text)) close = closes.get(filter.lastIndex - 1) ?? close;
    const over = /\s*OVER\s*\(/iy;
    over.lastIndex = close + 1;
    if (!over.test(text)) return true;
  }
  return false;
}

/** Whether `statement` groups the rows that match: with GROUP BY, or into one row by an aggregate. A union does neither. */
export function groupsItsRows(statement: string): boolean {
  const code = readCode(statement);
  return !SET_OPERATOR.test(code.text) && (/\bGROUP\s+BY\b/i.test(code.text) || aggregates(code));
}

/** Whether a count of the rows that match `statement` is not a count of the rows it returns. */
export function returnsFewerThanMatch(statement: string): boolean {
  const { text } = readCode(statement);
  return groupsItsRows(statement) || SET_OPERATOR.test(text) || /\bSELECT\s+DISTINCT\b/i.test(text);
}

/** Whether `statement` joins parts with UNION, INTERSECT or MINUS, in a subquery too. */
export function joinsStatements(statement: string): boolean {
  return SET_OPERATOR.test(statement.replace(NOT_CODE, ' '));
}
