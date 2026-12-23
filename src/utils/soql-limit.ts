/**
 * The LIMIT of a SoQL statement, read and written in place (#121), and its OFFSET, read only (#124):
 * every other character of the statement stays as the caller wrote it.
 *
 * READ 2026-12-22 from a public portal: `--` runs to a line feed, a block comment does not nest, and
 * LIMIT may stand after OFFSET. In a UNION, INTERSECT or MINUS a LIMIT belongs to the part it stands
 * in, while a stage after `|>` applies to the whole, so a limit on the whole is a stage of its own.
 * `SELECT :*, *` keeps every column of the stage before it, a system field included.
 */
import { NOT_CODE, SET_OPERATOR } from './soql-shape.js';

const SET_OPERATORS = new RegExp(SET_OPERATOR, 'gi');
const LIMIT = /(?<![A-Za-z_])(LIMIT\s+)(\d+)(?![\w.])/i;
const OFFSET = /(?<![A-Za-z_])OFFSET\s+(\d+)(?![\w.])/i;
const OFFSET_WORD = /(?<![A-Za-z_])OFFSET(?![A-Za-z_])/gi;

interface ReadStatement {
  /** Whether the last stage joins parts with UNION, INTERSECT or MINUS. */
  isUnion: boolean;
  /** The LIMIT of the last stage, or of its last part: the number, and where it stands. */
  limit?: { rows: number; start: number; end: number };
  /**
   * The rows the whole statement skips, 0 when OFFSET stands nowhere in it. Left out when that is not
   * certain: OFFSET stands in a union, beside a `|>`, in parentheses, in quoted text, in a comment, or
   * as a name (#124).
   */
  offset?: number;
  /** Where the statement's code ends: before a closing comment, line break or semicolon. */
  end: number;
}

/**
 * `text` at the same length, with each comment as spaces and quoted text as `#` (`bare`), and with
 * what stands in parentheses as `#` too (`shown`).
 */
function hide(text: string): { bare: string; shown: string } {
  const bare = text.replace(NOT_CODE, (hidden) => (/^(?:--|\/\*)/.test(hidden) ? ' ' : '#').repeat(hidden.length));
  let shown = '';
  let depth = 0;
  for (const at of bare.split('')) {
    if (at === ')') depth = Math.max(depth - 1, 0);
    shown += depth === 0 ? at : '#';
    if (at === '(') depth += 1;
  }
  return { bare, shown };
}

function read(statement: string): ReadStatement {
  const { bare, shown } = hide(statement);

  let end = bare.length;
  while (end > 0 && /[\s;]/.test(bare[end - 1])) end -= 1;

  const stage = shown.lastIndexOf('|>') + 1;
  const lastOperator = [...shown.slice(stage).matchAll(SET_OPERATORS)].at(-1);
  const part = stage + (lastOperator?.index ?? 0);
  const found = LIMIT.exec(shown.slice(part));
  const start = found ? part + found.index + found[1].length : 0;
  const offsets = [...statement.matchAll(OFFSET_WORD)].length;
  const ownOffset = offsets === 1 && part === 0 && !lastOperator ? OFFSET.exec(shown)?.[1] : undefined;
  return {
    isUnion: lastOperator !== undefined,
    limit: found ? { rows: parseInt(found[2], 10), start, end: start + found[2].length } : undefined,
    offset: offsets === 0 ? 0 : ownOffset === undefined ? undefined : parseInt(ownOffset, 10),
    end
  };
}

/**
 * The page `statement` asks for: the LIMIT it ends with, and the OFFSET of the whole where that is
 * certain. In a union the LIMIT belongs to the last part, and says nothing of the whole.
 */
export function ownPage(statement: string): { rows?: number; ofLastPart?: number; offset?: number } {
  const { isUnion, limit, offset } = read(statement);
  return isUnion ? { ofLastPart: limit?.rows, offset } : { rows: limit?.rows, offset };
}

/**
 * The page keyword `clause` holds where it takes none (#126): LIMIT or OFFSET with a number after it,
 * outside quotes, comments and parentheses. A column of either name has no number after it.
 */
export function pageWordIn(clause: string): 'LIMIT' | 'OFFSET' | undefined {
  const { shown } = hide(clause);
  if (LIMIT.test(shown)) return 'LIMIT';
  return OFFSET.test(shown) ? 'OFFSET' : undefined;
}

/** `statement` with `limit` (`LIMIT 5`, `LIMIT 5 OFFSET 2`) after its last clause. */
export function appendLimit(statement: string, limit: string): string {
  const { isUnion, end } = read(statement);
  return `${statement.slice(0, end)}${isUnion ? ' |> SELECT :*, *' : ''} ${limit}${statement.slice(end)}`;
}

/** `statement` limited to `rows`: its own LIMIT changed to that, or one added. */
export function limitTo(statement: string, rows: number): string {
  const { isUnion, limit } = read(statement);
  if (isUnion || !limit) return appendLimit(statement, `LIMIT ${rows}`);
  return `${statement.slice(0, limit.start)}${rows}${statement.slice(limit.end)}`;
}
