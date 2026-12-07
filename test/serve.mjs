#!/usr/bin/env node
// Local harness: serves site/ and proxies /api to a real NIM with the
// credentials added server-side. This is how the page gets tested in a browser
// without deploying anything to the NIM host, and without handing the password
// to the browser.
//
//   NIM_URL=https://nim.example.com node test/serve.mjs
//   NIM_URL=mock node test/serve.mjs        # answer /api from test/fixtures/k3s-live.json
//   NIM_URL=http://127.0.0.1:18443 NIM_IDENTITY_USER=admin@example.com node test/serve.mjs
//
// NIM_URL          required (e.g. https://nim.example.com)
// NIM_USER         default admin
// NIM_PW_FILE      default ~/.config/nimctl/admin.pw
// NIM_PASSWORD     overrides the file
// NIM_IDENTITY_USER  adds Nginx-Management-Suite-* headers (NIM reached directly
//                    with its own basic auth disabled, e.g. via kubectl port-forward)
// PORT             default 8899
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, normalize } from 'node:path';

const siteDir = new URL('../site/', import.meta.url).pathname;
const targetUrl = process.env.NIM_URL;
if (!targetUrl) {
  console.error('set NIM_URL (e.g. NIM_URL=https://nim.example.com or NIM_URL=mock)');
  process.exit(2);
}
// `mock` answers every /api call from a captured payload: that makes the browser
// suite runnable with no NIM at all, which is what keeps it deterministic.
const MOCK = targetUrl === 'mock';
const MOCK_BODY = MOCK
  ? readFileSync(new URL('./fixtures/k3s-live.json', import.meta.url))
  : null;
const target = MOCK ? null : new URL(targetUrl);
const port = Number(process.env.PORT ?? 8899);
const user = process.env.NIM_USER ?? 'admin';
const passwordFile = process.env.NIM_PW_FILE ?? join(homedir(), '.config/nimctl/admin.pw');

let password = process.env.NIM_PASSWORD ?? '';
if (!password) {
  try {
    password = readFileSync(passwordFile, 'utf8').trim();
  } catch {
    console.warn(`[!] no credentials: ${passwordFile} missing (set NIM_PASSWORD)`);
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

function apiHeaders() {
  const headers = { Accept: 'application/json' };
  if (password) headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  // Port-forwarded apigw: auth is off and identity normally arrives from the
  // ingress, so inject it the way the ingress would.
  if (process.env.NIM_IDENTITY_USER) {
    headers['Nginx-Management-Suite-User'] = process.env.NIM_IDENTITY_USER;
    headers['Nginx-Management-Suite-Username'] = process.env.NIM_IDENTITY_USER.split('@')[0];
    headers['Nginx-Management-Suite-Groups'] = process.env.NIM_IDENTITY_GROUP ?? 'admin';
    headers['Nginx-Management-Suite-Auth'] = 'Basic';
  }
  return headers;
}

function proxy(req, res) {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  const upstream = send(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers: { ...apiHeaders(), Host: target.host },
      rejectUnauthorized: false,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, {
        'content-type': upstreamRes.headers['content-type'] ?? 'application/json',
      });
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `proxy failed: ${error.message}` }));
  });
  req.pipe(upstream);
}

function serveStatic(req, res) {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  // Served at / locally, and under NIM at /ui/overview/upstreams/ (with the two
  // earlier paths still supported). Strip whichever prefix matched, the way the
  // nginx location does, so relative assets resolve.
  const prefixes = ['/ui/overview/upstreams', '/ui/upstreams-status', '/upstreams-status'];
  let rel = pathname;
  for (const prefix of prefixes) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) {
      rel = rel.slice(prefix.length);
      break;
    }
  }
  rel = rel.replace(/^\/+/, '');
  if (rel === '') rel = 'index.html';

  const file = normalize(join(siteDir, rel));
  if (!file.startsWith(normalize(siteDir))) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end(`not found: ${rel}`);
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

createServer((req, res) => {
  if (req.url?.startsWith('/api/')) {
    if (MOCK) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(MOCK_BODY);
      return undefined;
    }
    return proxy(req, res);
  }
  return serveStatic(req, res);
}).listen(port, () => {
  console.log(`serving ${siteDir} on http://127.0.0.1:${port}/  (api -> ${MOCK ? 'mock fixture' : target.origin})`);
});
