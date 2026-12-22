/**
 * A cached row answers only the portal it came from (#68).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleFetchTool } from '../tools/socrata-tools.js';
import { documentCache } from '../utils/cache.js';
import * as api from '../utils/api.js';

vi.mock('../utils/api.js');

beforeEach(() => {
  documentCache.clear();
  // Every portal holds the same dataset id and row id, and its rows say which portal sent them.
  vi.mocked(api.fetchFromSocrataApi).mockImplementation(async (_path, _params, baseUrl) => [{ id: 'row-1', served_from: baseUrl }] as never);
});
afterEach(() => {
  documentCache.clear();
  vi.resetAllMocks();
});

const requestsTo = (portal: string) =>
  vi.mocked(api.fetchFromSocrataApi).mock.calls.filter(([, , baseUrl]) => baseUrl === `https://${portal}`).length;

async function fetchRow(portal: string): Promise<string> {
  const reply = await handleFetchTool({ id: `record:${portal}:abcd-1234:row-1` });
  const { text, metadata } = JSON.parse(reply.content[0].text);
  expect(metadata.domain).toBe(portal);
  return JSON.parse(text).served_from;
}

it('the same dataset id and row on two portals: each makes its own request and returns its own row', async () => {
  const [a, b] = ['data.portal-a.example', 'data.portal-b.example'];
  expect(await fetchRow(a)).toBe(`https://${a}`);
  expect(await fetchRow(b)).toBe(`https://${b}`);
  const sent = [requestsTo(a), requestsTo(b)];
  expect(sent[0]).toBeGreaterThan(0);
  expect(sent[1]).toBe(sent[0]);

  // Asked again, each is answered from the cache with its own row.
  expect(await fetchRow(a)).toBe(`https://${a}`);
  expect(await fetchRow(b)).toBe(`https://${b}`);
  expect([requestsTo(a), requestsTo(b)]).toEqual(sent);
});
