// Servidor del quiz en vivo "Ingeniarte".
// Sirve la página y reparte los mensajes en tiempo real (Server-Sent Events).
// No necesita librerías: solo Node.js 18 o superior.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const INDEX_PATH = path.join(__dirname, 'index.html');
const TOPIC_RE = /^quizvivo26\/\d{6}\/(state|join|ans|brand|img|p\/[a-z0-9]{1,40})$/;
const MAX_BODY = 400000;
const RETAIN_HOURS = 12;

const retained = new Map(); // tema -> {p, at}
const subs = new Map();     // tema -> Set(respuestas SSE abiertas)

function sendEvent(res, t, p) {
  res.write('data: ' + JSON.stringify({t, p}) + '\n\n');
}

function serveIndex(res) {
  fs.readFile(INDEX_PATH, (err, buf) => {
    if (err) { res.writeHead(500); return res.end('No se encontró index.html'); }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache'});
    res.end(buf);
  });
}

function subscribe(req, res, url) {
  const topics = [...new Set(url.searchParams.getAll('t'))].filter(t => TOPIC_RE.test(t)).slice(0, 6);
  if (!topics.length) { res.writeHead(400); return res.end(); }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  for (const t of topics) {
    if (!subs.has(t)) subs.set(t, new Set());
    subs.get(t).add(res);
    const r = retained.get(t);
    if (r) sendEvent(res, t, r.p);
  }
  const hb = setInterval(() => res.write(': latido\n\n'), 20000);
  req.on('close', () => {
    clearInterval(hb);
    for (const t of topics) {
      const s = subs.get(t);
      if (s) { s.delete(res); if (!s.size) subs.delete(t); }
    }
  });
}

function publish(req, res) {
  let body = '', size = 0, aborted = false;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_BODY) { aborted = true; res.writeHead(413); res.end(); req.destroy(); return; }
    body += chunk;
  });
  req.on('end', () => {
    if (aborted) return;
    let m;
    try { m = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end(); }
    if (!m || !TOPIC_RE.test(m.t) || typeof m.p !== 'string') { res.writeHead(400); return res.end(); }
    if (m.r) {
      if (m.p) retained.set(m.t, {p: m.p, at: Date.now()});
      else retained.delete(m.t);
    }
    const s = subs.get(m.t);
    if (s) for (const r of s) sendEvent(r, m.t, m.p);
    res.writeHead(204, {'Cache-Control': 'no-store'});
    res.end();
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (p === '/api/ping') {
    res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    return res.end('{"ok":true}');
  }
  if (p === '/api/sub' && req.method === 'GET') return subscribe(req, res, url);
  if (p === '/api/pub' && req.method === 'POST') return publish(req, res);
  if (p === '/' || p === '/index.html' || p === '/host' || p === '/lider') return serveIndex(res);
  const foto = /^\/fotos\/([a-z0-9_-]{1,60})\.(jpe?g|png|webp)$/i.exec(p);
  if (foto) {
    const type = {jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp'}[foto[2].toLowerCase()];
    return fs.readFile(path.join(__dirname, 'fotos', foto[1] + '.' + foto[2]), (err, buf) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {'Content-Type': type, 'Cache-Control': 'public, max-age=86400'});
      res.end(buf);
    });
  }
  res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
  res.end('No encontrado');
}).listen(PORT, () => console.log('Quiz en vivo escuchando en el puerto ' + PORT));

// Limpia salas viejas
setInterval(() => {
  const limit = Date.now() - RETAIN_HOURS * 3600e3;
  for (const [t, r] of retained) if (r.at < limit) retained.delete(t);
}, 10 * 60 * 1000);
