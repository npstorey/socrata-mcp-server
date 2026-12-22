import axios, { type AxiosAdapter } from 'axios';

/** A data query's body as it left the server. */
export type DataQueryBody = { query: string; page?: { pageNumber: number; pageSize: number } };

/**
 * A portal in place of axios's adapter: every data query's body is recorded as it was sent, and
 * `answer` gives the rows. Any request that is not a data query is an error. `restore` puts
 * axios's own adapter back.
 */
export function installStubPortal(answer: (body: DataQueryBody) => unknown[]) {
  const saved = axios.defaults.adapter;
  const bodies: DataQueryBody[] = [];
  const adapter: AxiosAdapter = async (config) => {
    const { pathname } = new URL(config.url ?? '');
    if (!/^\/api\/v3\/views\/\w{4}-\w{4}\/query\.json$/.test(pathname)) {
      throw new Error(`the stub portal answers data queries only, not ${pathname}`);
    }
    const body = JSON.parse(String(config.data)) as DataQueryBody;
    bodies.push(body);
    return { data: answer(body), status: 200, statusText: 'OK', headers: {}, config };
  };
  axios.defaults.adapter = adapter;
  return {
    bodies,
    restore: () => {
      axios.defaults.adapter = saved;
    }
  };
}

/** Whether a data query is the server's own row count (`getRowCount`). */
export function isRowCount(body: DataQueryBody): boolean {
  return body.query.startsWith('SELECT count(*)') && !body.query.includes(' OFFSET ');
}
