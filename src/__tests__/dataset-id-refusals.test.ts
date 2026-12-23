/**
 * A dataset is named by a dataset id (#121): any other text there is refused, with nothing sent,
 * for `metadata`, `metrics` and `query`, whether it came in `dataset_id` or in `query`.
 */
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import { ErrorCode, McpError } from '../utils/mcp-errors.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const TYPES = ['metadata', 'metrics', 'query'] as const;
const savedAdapter = axios.defaults.adapter;
let sent: string[];

beforeEach(() => {
  sent = [];
  axios.defaults.adapter = async (config) => {
    sent.push(new URL(config.url ?? '').pathname);
    return { data: [{ count: '1' }], status: 200, statusText: 'OK', headers: {}, config };
  };
});
afterEach(() => {
  axios.defaults.adapter = savedAdapter;
});

const ask = (args: Record<string, unknown>) =>
  handleSocrataTool(socrataToolZodSchema.parse({ domain: 'portal.example.test', ...args }));

async function refusalOf(args: Record<string, unknown>): Promise<McpError> {
  const refusal = await ask(args).then(() => undefined, (error: unknown) => error);
  expect(sent, 'nothing is sent').toEqual([]);
  expect(refusal).toBeInstanceOf(McpError);
  expect((refusal as McpError).code).toBe(ErrorCode.InvalidParams);
  return refusal as McpError;
}

const NOT_IDS = ['pizza', '311', 'two words', 'abcd-12345', 'abcd_1234', 'abcd-1234.json', '../abcd-1234', 'https://portal.example.test/d/abcd-1234'];

describe.each(TYPES)('type %s', (type) => {
  it.each(NOT_IDS)('dataset_id "%s" is refused', async (text) => {
    const { message } = await refusalOf({ type, dataset_id: text });
    expect(message).toMatch(/^dataset_id is not a dataset id\./);
    expect(message).toContain('type "catalog"');
    expect(message, 'the text is not repeated').not.toContain(text);
    expect(misclassifyingWordsIn(message), message).toEqual([]);
  });

  it.each(NOT_IDS)('query "%s", with no dataset_id, is refused', async (text) => {
    const { message } = await refusalOf({ type, query: text });
    expect(misclassifyingWordsIn(message), message).toEqual([]);
  });

  it('an id in query does not stand in for a dataset_id that is not one', async () => {
    await refusalOf({ type, dataset_id: 'pizza', query: 'abcd-1234' });
  });
});

it('type query keeps the words of its refusal', async () => {
  for (const query of ['pizza', 'two words', 'SELECT boro']) {
    expect((await refusalOf({ type: 'query', query })).message).toContain(
      'Dataset ID (from dataset_id field, or from query field if not a SoQL SELECT) is required for type=query operation.'
    );
  }
});

describe('a dataset id is sent as before', () => {
  const VIEW = '/api/views/';
  it.each([
    ['metadata', { dataset_id: 'abcd-1234' }, [`${VIEW}abcd-1234`]],
    ['metadata', { query: 'ABCD-1234' }, [`${VIEW}ABCD-1234`]],
    ['metadata', { dataset_id: ' abcd-1234 ' }, [`${VIEW}%20abcd-1234`]],
    ['metrics', { dataset_id: 'ABCD-1234' }, [`${VIEW}ABCD-1234`, '/resource/ABCD-1234.json']],
    ['metrics', { query: ' abcd-1234 ' }, [`${VIEW}%20abcd-1234`, '/resource/%20abcd-1234%20.json']],
    ['query', { dataset_id: 'ABCD-1234' }, Array(2).fill('/api/v3/views/abcd-1234/query.json')],
    ['query', { query: ' ABCD-1234 ' }, Array(2).fill('/api/v3/views/abcd-1234/query.json')],
    ['query', { dataset_id: ' abcd-1234 ' }, Array(2).fill('/resource/%20abcd-1234%20.json')]
  ])('type %s, %o', async (type, args, paths) => {
    await ask({ type, ...args });
    expect(sent.sort()).toEqual([...paths].sort());
  });

  it('a phrase beside a dataset_id is still a phrase', async () => {
    await ask({ type: 'metadata', dataset_id: 'abcd-1234', query: 'pizza' });
    expect(sent).toEqual([`${VIEW}abcd-1234`]);
  });
});
