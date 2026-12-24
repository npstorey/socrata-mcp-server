/**
 * Portals by name, on loopback: every request the default axios instance sends, to any host, port
 * or scheme, reaches a server here instead. The agents set below only choose where a socket goes,
 * so the URL, the headers and the redirects are the ones axios and follow-redirects make. An
 * `https:` request is spoken without TLS, which is under the HTTP it carries.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import axios from 'axios';

export type Seen = { method: string; url: string; token: string | undefined };
type Answer = { status?: number; location?: string; body?: unknown };

export interface LoopbackPortals {
  /** Every request received, in order. `url` holds the scheme, the host as sent, and the path without its query. */
  seen: Seen[];
  /** What a request is answered; an empty list of rows unless set. */
  answer: (url: string) => Answer;
  reset: () => void;
  close: () => Promise<void>;
}

export async function loopbackPortals(): Promise<LoopbackPortals> {
  const none = (): Answer => ({});
  const portals = { seen: [], answer: none } as unknown as LoopbackPortals;

  const listen = async (scheme: string) => {
    const server = http.createServer((req, res) => {
      const url = `${scheme}://${req.headers.host}${req.url?.split('?')[0]}`;
      portals.seen.push({ method: req.method ?? '', url, token: req.headers['x-app-token'] as string | undefined });
      const { status = 200, location, body = [] } = portals.answer(url);
      req.resume();
      res.writeHead(status, { 'Content-Type': 'application/json', ...(location ? { Location: location } : {}) });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    return { server, connect: () => net.connect(port, '127.0.0.1') };
  };
  const secure = await listen('https');
  const plain = await listen('http');

  const { httpAgent, httpsAgent, proxy } = axios.defaults;
  axios.defaults.httpAgent = Object.assign(new http.Agent(), { createConnection: plain.connect });
  axios.defaults.httpsAgent = Object.assign(new https.Agent(), { createConnection: secure.connect });
  axios.defaults.proxy = false;

  portals.reset = () => {
    portals.seen.length = 0;
    portals.answer = none;
  };
  portals.close = async () => {
    Object.assign(axios.defaults, { httpAgent, httpsAgent, proxy });
    for (const { server } of [secure, plain]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
  return portals;
}
