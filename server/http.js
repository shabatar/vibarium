// HTTP plumbing: security checks, JSON helpers and static files.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BODY_BYTES = 1024 * 1024;

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

export function startEventStream(res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', ...SECURITY_HEADERS });
}

// This server can start processes, so a random website must not be able to reach it.
// The Host check stops DNS rebinding and the Origin check stops cross-site requests.
export function guardRequest(req, port) {
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  if (!hosts.has(req.headers.host)) throw new HttpError(403, 'Bad host.');
  if (req.method === 'GET' || req.method === 'HEAD') {
    // Following a link here from another site is fine: the page itself holds no data.
    const site = req.headers['sec-fetch-site'];
    if (req.url.startsWith('/api/') && site && !['same-origin', 'none'].includes(site)) {
      throw new HttpError(403, 'Cross-site request refused.');
    }
    return;
  }
  const { origin } = req.headers;
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* stays null, and is refused below */ }
    if (!hosts.has(host)) throw new HttpError(403, 'Cross-site request refused.');
  }
  if (!(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new HttpError(415, 'Send JSON.');
  }
}

export const readJsonBody = (req) => new Promise((resolve, reject) => {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reject(new HttpError(413, 'That is too big.'));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!chunks.length) { resolve({}); return; }
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      resolve(parsed);
    } catch {
      reject(new HttpError(400, 'Bad JSON.'));
    }
  });
  req.on('error', reject);
});

export function serveStatic(root, pathname, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Not allowed.');
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const type = CONTENT_TYPES[path.extname(relative)];
  const full = path.resolve(root, relative);
  if (!type || !full.startsWith(`${root}${path.sep}`) || !fs.existsSync(full)) throw new HttpError(404, 'Not found.');
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', ...SECURITY_HEADERS });
  res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(full));
}
