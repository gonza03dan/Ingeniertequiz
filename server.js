// Servidor del quiz en vivo "Ingeniarte".
// Sirve la página y reparte los mensajes en tiempo real (Server-Sent Events).
// No necesita librerías: solo Node.js 18 o superior.
// Optimizado para ~100 participantes simultáneos: cada mensaje se prepara una sola vez,
// la página va comprimida y las fotos/logo se descargan como archivos con caché.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const INDEX_PATH = path.join(__dirname, 'index.html');
const TOPIC_RE = /^quizvivo26\/\d{6}\/(state|join|ans|brand|img|p\/[a-z0-9]{1,40})$/;
const MAX_BODY = 400000;
const RETAIN_HOURS = 12;
const BLOB_LIMIT = 40 * 1024 * 1024; // memoria máxima para fotos/logos subidos desde /host

const retained = new Map(); // tema -> {frame, at}
const subs = new Map();     // tema -> Set(respuestas SSE abiertas)
const blobs = new Map();    // nombre -> {buf, type, at}
let blobBytes = 0;

const frameOf = (t, p) => 'data: ' + JSON.stringify({t, p}) + '\n\n';

/* ---------- página (en memoria y comprimida) ---------- */
let page = null;
function loadPage() {
  try {
    const st = fs.statSync(INDEX_PATH);
    if (page && page.mtime === st.mtimeMs) return page;
    const raw = fs.readFileSync(INDEX_PATH);
    page = {mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw, {level: 9})};
  } catch (e) { page = null; }
  return page;
}
function serveIndex(req, res) {
  const pg = loadPage();
  if (!pg) { res.writeHead(500); return res.end('No se encontró index.html'); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Vary': 'Accept-Encoding', ...(gz ? {'Content-Encoding': 'gzip'} : {})});
  res.end(gz ? pg.gz : pg.raw);
}

/* ---------- fotos fijas (carpeta fotos/) ---------- */
const fotoCache = new Map();
function serveFoto(res, name, ext) {
  const key = name + '.' + ext;
  const type = {jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp'}[ext.toLowerCase()];
  const send = buf => { res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'public, max-age=86400'}); res.end(buf); };
  if (fotoCache.has(key)) return send(fotoCache.get(key));
  fs.readFile(path.join(__dirname, 'fotos', key), (err, buf) => {
    if (err) { res.writeHead(404); return res.end(); }
    fotoCache.set(key, buf); send(buf);
  });
}

/* ---------- tiempo real ---------- */
function subscribe(req, res, url) {
  const topics = [...new Set(url.searchParams.getAll('t'))].filter(t => TOPIC_RE.test(t)).slice(0, 6);
  if (!topics.length) { res.writeHead(400); return res.end(); }
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true, 15000);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  let first = 'retry: 2000\n\n';
  for (const t of topics) {
    if (!subs.has(t)) subs.set(t, new Set());
    subs.get(t).add(res);
    const r = retained.get(t);
    if (r) first += r.frame;
  }
  res.write(first);
  const hb = setInterval(() => res.write(': latido\n\n'), 20000);
  req.on('close', () => {
    clearInterval(hb);
    for (const t of topics) {
      const s = subs.get(t);
      if (s) { s.delete(res); if (!s.size) subs.delete(t); }
    }
  });
}

function readBody(req, res, cb) {
  const chunks = []; let size = 0, aborted = false;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) { aborted = true; res.writeHead(413); res.end(); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => { if (!aborted) cb(Buffer.concat(chunks).toString('utf8')); });
}

function publish(req, res) {
  readBody(req, res, body => {
    let m;
    try { m = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end(); }
    if (!m || !TOPIC_RE.test(m.t) || typeof m.p !== 'string') { res.writeHead(400); return res.end(); }
    const frame = frameOf(m.t, m.p); // se prepara una sola vez para todos
    if (m.r) {
      if (m.p) retained.set(m.t, {frame, at: Date.now()});
      else retained.delete(m.t);
    }
    const s = subs.get(m.t);
    if (s) for (const r of s) r.write(frame);
    res.writeHead(204, {'Cache-Control': 'no-store'});
    res.end();
  });
}

/* ---------- fotos y logo subidos desde /host ---------- */
function uploadBlob(req, res) {
  readBody(req, res, body => {
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(body.trim());
    if (!m) { res.writeHead(400); return res.end(); }
    const buf = Buffer.from(m[2], 'base64');
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
    const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '.' + ext;
    if (!blobs.has(name)) {
      blobs.set(name, {buf, type: 'image/' + m[1], at: Date.now()});
      blobBytes += buf.length;
      for (const [k, v] of blobs) { if (blobBytes <= BLOB_LIMIT) break; blobs.delete(k); blobBytes -= v.buf.length; }
    }
    res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    res.end(JSON.stringify({url: '/blob/' + name}));
  });
}
function serveBlob(res, name) {
  const b = blobs.get(name);
  if (!b) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {'Content-Type': b.type, 'Cache-Control': 'public, max-age=31536000, immutable'});
  res.end(b.buf);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p === '/api/ping') {
    res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    return res.end('{"ok":true,"blob":true}');
  }
  if (p === '/api/sub' && req.method === 'GET') return subscribe(req, res, url);
  if (p === '/api/pub' && req.method === 'POST') return publish(req, res);
  if (p === '/api/blob' && req.method === 'POST') return uploadBlob(req, res);
  if (p === '/' || p === '/index.html' || p === '/host' || p === '/lider') return serveIndex(req, res);
  const foto = /^\/fotos\/([a-z0-9_-]{1,60})\.(jpe?g|png|webp)$/i.exec(p);
  if (foto) return serveFoto(res, foto[1], foto[2]);
  const blob = /^\/blob\/([a-f0-9]{20}\.(jpg|png|webp))$/.exec(p);
  if (blob) return serveBlob(res, blob[1]);
  res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
  res.end('No encontrado');
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.listen(PORT, () => console.log('Quiz en vivo escuchando en el puerto ' + PORT));

// Limpia salas viejas
setInterval(() => {
  const limit = Date.now() - RETAIN_HOURS * 3600e3;
  for (const [t, r] of retained) if (r.at < limit) retained.delete(t);
}, 10 * 60 * 1000);
