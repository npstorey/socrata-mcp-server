/**
 * How many rows a statement yields on a portal that holds `held` rows, for a stub portal.
 *
 * READ 2026-12-22 from a public portal: `--` runs to a line feed and to nothing else; a block
 * comment does not nest; a backslash escapes in a double-quoted text and nowhere else; `;` is
 * refused, and so is an open quote, comment or parenthesis; a part of a UNION takes a LIMIT and an
 * OFFSET of its own, in either order and once each; a stage after `|>` applies to the whole union
 * before it. A UNION is read as UNION ALL here.
 */
export function rowsYielded(statement: string, held: number): number {
  const code = codeOf(statement);
  return code.split('|>').reduce((rows, stage) => {
    const parts = stage.split(/(?<![A-Za-z_]\w*)(?:UNION|INTERSECT|MINUS)\b(?:\s+ALL\b)?/i);
    if (parts.some((part) => !/^\s*(?:SELECT\b|\(\?\s*$)/i.test(part))) throw new Error(`the stub portal refuses: ${stage}`);
    return parts.reduce((sum, part) => sum + page(part, rows), 0);
  }, held);
}

function page(part: string, rows: number): number {
  const taken = (clause: string): number | undefined => {
    const given = [...part.matchAll(new RegExp(`(?<![A-Za-z_]\\w*)${clause}\\b\\s*(\\S*)`, 'gi'))].map((match) => match[1]);
    if (given.length > 1 || given.some((value) => !/^\d+$/.test(value))) throw new Error(`the stub portal refuses: ${part}`);
    return given.length ? Number(given[0]) : undefined;
  };
  return Math.min(Math.max(rows - (taken('OFFSET') ?? 0), 0), taken('LIMIT') ?? Infinity);
}

/** `statement` with each quoted text, name in backticks and parenthesis as `?`, and each comment as a space. */
function codeOf(statement: string): string {
  let code = '';
  let depth = 0;
  for (let i = 0; i < statement.length; i++) {
    const at = statement[i];
    const opens = statement.slice(i, i + 2);
    let closes: string | undefined;
    if (opens === '--') closes = '\n';
    else if (opens === '/*') closes = '*/';
    else if (at === "'" || at === '"' || at === '`') closes = at;
    if (closes) {
      let end = i + (closes === '*/' ? 2 : 1);
      while (end < statement.length && !statement.startsWith(closes, end)) end += at === '"' && statement[end] === '\\' ? 2 : 1;
      if (end >= statement.length && closes !== '\n') throw new Error(`the stub portal refuses an open ${opens}`);
      if (depth === 0) code += closes === '\n' || closes === '*/' ? ' ' : '?';
      i = end + closes.length - 1;
      continue;
    }
    if (at === ';') throw new Error('the stub portal refuses ;');
    if (at === ')') depth -= 1;
    if (depth < 0) throw new Error('the stub portal refuses an extra )');
    if (depth === 0) code += at === ')' ? '?' : at;
    if (at === '(') depth += 1;
  }
  if (depth > 0) throw new Error('the stub portal refuses an open (');
  return code;
}
