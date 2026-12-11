'use strict';
/* 加密音频的本机解密代理 —— 引擎（ffmpeg）只认 http(s) URL，所以把「CDN 密文 + 解密器」
 * 换成一个 127.0.0.1 的明文地址交给它。
 *
 * 与格式无关：入参是 `umcrypto` 探测出来的 descriptor（kind / footerLen / ekey），
 * 具体怎么解由 wasm 里的 rust registry 决定，这里一行格式分支都没有。
 *
 * 为什么不是「先整首解密再播」：mflac 动辄 50 MB，整首下完才出声不可接受。
 * 这里按 Range 转发：引擎要哪段就解哪段（等长流密码，任意偏移可解），
 * 密文只在内存里过一遍，磁盘上从头到尾没有密文。
 *
 * 令牌而不是裸 URL：引擎拿到的地址不能带 ekey（会被日志/诊断包带出去），
 * 且令牌可失效——URL 本身有时效，换歌/过期就换一条。 */

const http = require('http');
const { Readable } = require('stream');
const umcrypto = require('./umcrypto');

const TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const TOKEN_CAP = 64;

let server = null;
let port = 0;
let starting = null;
const tokens = new Map();
const wasmPath = process.env.ANNIE_UMCRYPTO_WASM || undefined;

function netFetchOf() {
  try { return require('electron').net.fetch; } catch { return globalThis.fetch; }
}

function prune() {
  const now = Date.now();
  for (const [key, value] of tokens) {
    if (now - value.at > TOKEN_TTL_MS) tokens.delete(key);
  }
  while (tokens.size > TOKEN_CAP) {
    const oldest = tokens.keys().next().value;
    tokens.delete(oldest);
  }
}

async function ensureServer() {
  if (server) return port;
  if (starting) return starting;
  starting = new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        try {
          res.statusCode = 500;
          res.end('umproxy: ' + e.message);
        } catch { /* 连接已断 */ }
      });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      server = srv;
      port = srv.address().port;
      console.log('[umproxy] listening 127.0.0.1:' + port);
      resolve(port);
    });
  });
  return starting;
}

function register(descriptor) {
  prune();
  const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
  tokens.set(token, { ...descriptor, at: Date.now() });
  return token;
}

async function localUrlFor(descriptor) {
  if (!descriptor || !descriptor.url || !descriptor.ekey) {
    throw new Error('umproxy: descriptor 缺 url 或 ekey');
  }
  const p = await ensureServer();
  const token = register(descriptor);
  return 'http://127.0.0.1:' + p + '/u/' + token;
}

function parseRange(header, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  const startText = m[1];
  const endText = m[2];
  if (!startText && !endText) return null;
  let start;
  let end;
  if (!startText) {
    const suffix = parseInt(endText, 10);
    if (!suffix) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = parseInt(startText, 10);
    end = endText ? parseInt(endText, 10) : total - 1;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) return null;
  return { start, end: Math.max(start, end) };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const token = url.pathname.startsWith('/u/') ? url.pathname.slice(3) : '';
  const entry = tokens.get(token);
  if (!entry) {
    res.statusCode = 404;
    res.end('unknown token');
    return;
  }
  const fetchImpl = netFetchOf();
  const headHeaders = { 'User-Agent': 'okhttp/5.5.1' };

  if (req.method === 'HEAD') {
    const r = await fetchImpl(entry.url, { method: 'HEAD', headers: headHeaders });
    const total = Number(r.headers.get('content-length')) || 0;
    const plain = Math.max(0, total - (entry.footerLen || 0));
    res.setHeader('Content-Type', entry.contentType || 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    if (plain) res.setHeader('Content-Length', String(plain));
    res.statusCode = 200;
    res.end();
    return;
  }

  const crypto = await umcrypto.open(entry, entry.ekey, wasmPath);
  const closeCrypto = () => { try { crypto.close(); } catch { /* 已释放 */ } };
  res.on('close', closeCrypto);

  let plainTotal = entry.plainLen || 0;
  if (!plainTotal) {
    const head = await fetchImpl(entry.url, { method: 'HEAD', headers: headHeaders });
    plainTotal = Math.max(0, (Number(head.headers.get('content-length')) || 0) - (entry.footerLen || 0));
  }

  const range = plainTotal ? parseRange(req.headers.range, plainTotal) : null;
  const start = range ? range.start : 0;
  const end = range ? range.end : plainTotal ? plainTotal - 1 : -1;

  const upstreamHeaders = { ...headHeaders };
  if (plainTotal) upstreamHeaders.Range = 'bytes=' + start + '-' + end;

  const upstream = await fetchImpl(entry.url, { headers: upstreamHeaders });
  if (!upstream.ok && upstream.status !== 206) {
    res.statusCode = upstream.status;
    res.end('upstream ' + upstream.status);
    return;
  }

  res.setHeader('Content-Type', entry.contentType || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  if (plainTotal) {
    const bodyLen = Math.max(0, end - start + 1);
    res.setHeader('Content-Length', String(bodyLen));
    if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + plainTotal);
    res.statusCode = range ? 206 : 200;
  } else {
    res.statusCode = 200;
  }

  const stream = Readable.fromWeb(upstream.body);
  let position = start;
  let pending = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    pending = Buffer.concat([pending, Buffer.from(chunk)]);
    if (pending.length < 64 * 1024) return;
    const piece = pending;
    pending = Buffer.alloc(0);
    crypto.decrypt(piece, position);
    position += piece.length;
    if (!res.write(piece)) stream.pause();
  });
  res.on('drain', () => stream.resume());
  stream.on('end', () => {
    if (pending.length) {
      crypto.decrypt(pending, position);
      position += pending.length;
      res.write(pending);
    }
    res.end();
  });
  stream.on('error', () => { try { res.end(); } catch { /* 已断 */ } });
  req.on('close', () => { stream.destroy(); closeCrypto(); });
}

module.exports = { localUrlFor, ensureServer, tokens };
