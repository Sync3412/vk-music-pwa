// Local dev / LAN server: serves the static PWA and mounts the exact same
// proxy handler as the Cloudflare Worker under /api/*.
//   node server.mjs            -> http://localhost:8080
//   node server.mjs --lan      -> also reachable from the phone on the same Wi-Fi
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { handle } from './worker/core.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const LAN = process.argv.includes('--lan');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// File-backed stand-in for the Cloudflare KV namespace used by the accounts
// API, so `node server.mjs` can register/login/sync locally too.
function makeLocalKv() {
  const file = path.join(ROOT, '.wrangler', 'local-accounts-kv.json');
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch {
    data = {};
  }
  let saveTimer = null;
  const flush = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    } catch {
      // local dev cache write failure is non-fatal
    }
  };
  const schedule = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 50);
  };
  return {
    async get(key) {
      const entry = data[key];
      if (!entry) return null;
      if (entry.exp && entry.exp < Date.now()) {
        delete data[key];
        schedule();
        return null;
      }
      return entry.v;
    },
    async put(key, value, opts = {}) {
      const ttl = Number(opts && opts.expirationTtl) || 0;
      data[key] = { v: String(value), exp: ttl > 0 ? Date.now() + ttl * 1000 : 0 };
      schedule();
    },
    async delete(key) {
      delete data[key];
      schedule();
    },
  };
}

const LOCAL_KV = makeLocalKv();

async function proxy(req, res, pathname, search) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers.set(k, v);
  }
  // Preserve the real origin the browser used: stream handlers rewrite URLs
  // against url.origin (a hardcoded proxy.local would be unreachable).
  const host = req.headers.host || 'localhost';
  const request = new Request(`http://${host}${pathname}${search}`, {
    method: req.method,
    headers,
    body: body && body.length ? body : undefined,
  });
  const response = await handle(request, { ACCOUNTS: LOCAL_KV }, { baseUrl: `http://${host}/api` });
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const filePath = path.join(ROOT, rel);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await proxy(req, res, url.pathname.slice(4), url.search);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(String(e && e.stack ? e.stack : e));
  }
});

server.listen(PORT, LAN ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`PWA:     http://localhost:${PORT}/`);
  console.log(`Proxy:   http://localhost:${PORT}/api/health`);
  console.log(`Account: http://localhost:${PORT}/api/account/me`);
  if (LAN) {
    for (const nets of Object.values(os.networkInterfaces())) {
      for (const net of nets || []) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`LAN:     http://${net.address}:${PORT}/  (open this on the phone)`);
        }
      }
    }
  }
});
