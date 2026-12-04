'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const { openDb } = require('./db');
const { seed } = require('./seed');
const { createManager, GameError } = require('./game');
const wsLib = require('./ws');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const PORT = Number(process.env.PORT || 3000);
const BIND = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = openDb(path.join(DATA_DIR, 'quiz.db'));
const seeded = seed(db);
const mgr = createManager(db);

// كلمة مرور صفحة إدارة بنك الأسئلة: من المتغير ADMIN_PASSWORD، وإلا تُولَّد مرة واحدة وتُحفظ
function adminPassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  const f = path.join(DATA_DIR, 'admin-password.txt');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  const pw = crypto.randomBytes(9).toString('base64url');
  fs.writeFileSync(f, pw + '\n', { mode: 0o600 });
  console.log(`\n  كلمة مرور صفحة الإدارة (/admin.html): ${pw}\n  (محفوظة في ${f})\n`);
  return pw;
}
const ADMIN_PW = adminPassword();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const adminOk = (req) => crypto.timingSafeEqual(sha(req.headers['x-admin-key'] || ''), sha(ADMIN_PW));

// ───────────── أدوات ─────────────
const hits = new Map();
function limited(key, max, windowMs) {
  const t = Date.now();
  let h = hits.get(key);
  if (!h || h.reset < t) { h = { n: 0, reset: t + windowMs }; hits.set(key, h); }
  return ++h.n > max;
}
setInterval(() => { const t = Date.now(); for (const [k, h] of hits) if (h.reset < t) hits.delete(k); }, 60000).unref();

function clientIp(req) {
  if (TRUST_PROXY) {
    const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (x) return x;
  }
  return req.socket.remoteAddress || '?';
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
  "connect-src 'self' ws: wss:; img-src 'self' data:; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function secHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}
function sendJson(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new GameError('الطلب كبير جداً')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new GameError('بيانات غير صحيحة')); } });
    req.on('error', reject);
  });
}

const gz = new Map();
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  let file;
  try { file = path.join(PUBLIC, decodeURIComponent(pathname)); } catch { res.writeHead(400); return res.end(); }
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('غير موجود'); }
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const h = { 'Content-Type': type, 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300' };
    if (ext === '.html') h['Content-Security-Policy'] = CSP;
    const wantsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && /^(\.html|\.js|\.css|\.json|\.svg)$/.test(ext);
    if (wantsGzip) {
      const key = file + st.mtimeMs;
      let buf = gz.get(key);
      if (!buf) { buf = zlib.gzipSync(fs.readFileSync(file)); gz.set(key, buf); }
      h['Content-Encoding'] = 'gzip'; h['Vary'] = 'Accept-Encoding'; h['Content-Length'] = buf.length;
      res.writeHead(200, h);
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    h['Content-Length'] = st.size;
    res.writeHead(200, h);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ───────────── واجهات عامة ─────────────
function categoriesPublic() {
  const rows = db.all(`SELECT c.id,c.name,c.icon,
    SUM(CASE WHEN q.points=200 AND q.active=1 THEN 1 ELSE 0 END) AS n200,
    SUM(CASE WHEN q.points=400 AND q.active=1 THEN 1 ELSE 0 END) AS n400,
    SUM(CASE WHEN q.points=600 AND q.active=1 THEN 1 ELSE 0 END) AS n600
    FROM categories c LEFT JOIN questions q ON q.category_id=c.id WHERE c.active=1 GROUP BY c.id ORDER BY c.id`);
  return rows.map((r) => ({ id: r.id, name: r.name, icon: r.icon, counts: { 200: r.n200 || 0, 400: r.n400 || 0, 600: r.n600 || 0 }, ok: (r.n200 || 0) >= 2 && (r.n400 || 0) >= 2 && (r.n600 || 0) >= 2 }));
}

async function api(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);
  if (req.method === 'GET' && p === '/api/health') return sendJson(res, 200, { ok: true, ...mgr.stats(), seeded });
  if (req.method === 'GET' && p === '/api/categories') return sendJson(res, 200, categoriesPublic());

  if (req.method === 'POST' && p === '/api/rooms') {
    if (limited('create:' + ip, 15, 10 * 60 * 1000)) throw new GameError('محاولات كثيرة، حاول بعد قليل');
    const b = await readBody(req);
    const { room, player } = mgr.createRoom({ name: b.name, mode: b.mode });
    return sendJson(res, 200, { code: room.code, token: player.token, playerId: player.id });
  }
  if (req.method === 'POST' && p === '/api/join') {
    if (limited('join:' + ip, 60, 5 * 60 * 1000)) throw new GameError('محاولات كثيرة، حاول بعد قليل');
    const b = await readBody(req);
    const { room, player } = mgr.joinRoom(String(b.code || '').trim(), { name: b.name, token: b.token });
    return sendJson(res, 200, { code: room.code, token: player.token, playerId: player.id, host: player.isHost });
  }
  let m;
  if (req.method === 'GET' && (m = p.match(/^\/api\/room\/(\d{6})$/))) {
    if (limited('info:' + ip, 120, 5 * 60 * 1000)) throw new GameError('محاولات كثيرة، حاول بعد قليل');
    const info = mgr.roomInfo(m[1]);
    return sendJson(res, info ? 200 : 404, info || { exists: false });
  }
  if (p.startsWith('/api/admin/')) return admin(req, res, url, ip);
  return sendJson(res, 404, { error: 'غير موجود' });
}

// ───────────── إدارة بنك الأسئلة ─────────────
async function admin(req, res, url, ip) {
  if (limited('adm:' + ip, 300, 5 * 60 * 1000)) throw new GameError('محاولات كثيرة');
  if (!adminOk(req)) {
    if (limited('admfail:' + ip, 10, 10 * 60 * 1000)) throw new GameError('محاولات خاطئة كثيرة، حاول لاحقاً');
    return sendJson(res, 401, { error: 'كلمة المرور غير صحيحة' });
  }
  const p = url.pathname.slice('/api/admin'.length);
  const M = req.method;
  let m;
  const validQ = (b) => {
    const points = Number(b.points);
    if (![200, 400, 600].includes(points)) throw new GameError('قيمة النقاط يجب أن تكون 200 أو 400 أو 600');
    const text = String(b.text || '').trim(); const answer = String(b.answer || '').trim();
    if (!text || text.length > 500) throw new GameError('نص السؤال مطلوب (حتى 500 حرف)');
    if (!answer || answer.length > 200) throw new GameError('الإجابة مطلوبة (حتى 200 حرف)');
    return { points, text, answer };
  };

  if (M === 'GET' && p === '/ping') return sendJson(res, 200, { ok: true });
  if (M === 'GET' && p === '/categories') {
    const rows = db.all(`SELECT c.id,c.name,c.icon,c.active,
      SUM(CASE WHEN q.points=200 THEN 1 ELSE 0 END) AS n200, SUM(CASE WHEN q.points=400 THEN 1 ELSE 0 END) AS n400, SUM(CASE WHEN q.points=600 THEN 1 ELSE 0 END) AS n600
      FROM categories c LEFT JOIN questions q ON q.category_id=c.id AND q.active=1 GROUP BY c.id ORDER BY c.id`);
    return sendJson(res, 200, rows.map((r) => ({ id: r.id, name: r.name, icon: r.icon, active: !!r.active, counts: { 200: r.n200 || 0, 400: r.n400 || 0, 600: r.n600 || 0 } })));
  }
  if (M === 'POST' && p === '/categories') {
    const b = await readBody(req);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) throw new GameError('اسم التصنيف مطلوب');
    if (db.get('SELECT 1 AS x FROM categories WHERE name=?', name)) throw new GameError('يوجد تصنيف بهذا الاسم');
    const r = db.run('INSERT INTO categories(name,icon) VALUES(?,?)', name, String(b.icon || '').slice(0, 4));
    return sendJson(res, 200, { id: Number(r.lastInsertRowid) });
  }
  if ((m = p.match(/^\/categories\/(\d+)$/))) {
    const id = Number(m[1]);
    if (M === 'PUT') {
      const b = await readBody(req);
      const c = db.get('SELECT * FROM categories WHERE id=?', id);
      if (!c) return sendJson(res, 404, { error: 'غير موجود' });
      const name = b.name !== undefined ? String(b.name).trim().slice(0, 40) : c.name;
      if (!name) throw new GameError('اسم التصنيف مطلوب');
      const dup = db.get('SELECT id FROM categories WHERE name=? AND id<>?', name, id);
      if (dup) throw new GameError('يوجد تصنيف بهذا الاسم');
      db.run('UPDATE categories SET name=?, icon=?, active=? WHERE id=?', name, b.icon !== undefined ? String(b.icon).slice(0, 4) : c.icon, b.active !== undefined ? (b.active ? 1 : 0) : c.active, id);
      return sendJson(res, 200, { ok: true });
    }
    if (M === 'DELETE') { db.run('DELETE FROM categories WHERE id=?', id); return sendJson(res, 200, { ok: true }); }
  }
  if (M === 'GET' && p === '/questions') {
    const cat = Number(url.searchParams.get('category'));
    const s = String(url.searchParams.get('q') || '').trim();
    const rows = db.all(`SELECT id,category_id,points,text,answer,active FROM questions WHERE category_id=? AND (?='' OR text LIKE ? OR answer LIKE ?) ORDER BY points,id`, cat, s, `%${s}%`, `%${s}%`);
    return sendJson(res, 200, rows.map((r) => ({ ...r, active: !!r.active })));
  }
  if (M === 'POST' && p === '/questions') {
    const b = await readBody(req);
    const q = validQ(b);
    if (!db.get('SELECT 1 AS x FROM categories WHERE id=?', Number(b.category_id))) throw new GameError('تصنيف غير موجود');
    if (db.get('SELECT 1 AS x FROM questions WHERE category_id=? AND text=?', Number(b.category_id), q.text)) throw new GameError('هذا السؤال موجود مسبقاً في التصنيف');
    const r = db.run('INSERT INTO questions(category_id,points,text,answer,created_at) VALUES(?,?,?,?,?)', Number(b.category_id), q.points, q.text, q.answer, Date.now());
    return sendJson(res, 200, { id: Number(r.lastInsertRowid) });
  }
  if ((m = p.match(/^\/questions\/(\d+)$/))) {
    const id = Number(m[1]);
    if (M === 'PUT') {
      const b = await readBody(req);
      const cur = db.get('SELECT * FROM questions WHERE id=?', id);
      if (!cur) return sendJson(res, 404, { error: 'غير موجود' });
      const q = validQ({ points: b.points ?? cur.points, text: b.text ?? cur.text, answer: b.answer ?? cur.answer });
      db.run('UPDATE questions SET points=?, text=?, answer=?, active=? WHERE id=?', q.points, q.text, q.answer, b.active !== undefined ? (b.active ? 1 : 0) : cur.active, id);
      return sendJson(res, 200, { ok: true });
    }
    if (M === 'DELETE') { db.run('DELETE FROM questions WHERE id=?', id); return sendJson(res, 200, { ok: true }); }
  }
  if (M === 'GET' && p === '/export') {
    const cats = db.all('SELECT id,name,icon,active FROM categories ORDER BY id').map((c) => ({
      name: c.name, icon: c.icon, active: !!c.active,
      questions: db.all('SELECT points,text,answer,active FROM questions WHERE category_id=? ORDER BY points,id', c.id).map((q) => ({ ...q, active: !!q.active })),
    }));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="question-bank.json"' });
    return res.end(JSON.stringify({ version: 1, categories: cats }, null, 1));
  }
  if (M === 'POST' && p === '/import') {
    const b = await readBody(req, 5 * 1024 * 1024);
    if (!Array.isArray(b.categories)) throw new GameError('صيغة الملف غير صحيحة');
    let addedQ = 0, addedC = 0;
    db.tx(() => {
      for (const c of b.categories) {
        const name = String(c.name || '').trim().slice(0, 40);
        if (!name) continue;
        let row = db.get('SELECT id FROM categories WHERE name=?', name);
        if (!row) { row = { id: Number(db.run('INSERT INTO categories(name,icon) VALUES(?,?)', name, String(c.icon || '').slice(0, 4)).lastInsertRowid) }; addedC++; }
        for (const q of c.questions || []) {
          let v; try { v = validQ(q); } catch { continue; }
          if (db.get('SELECT 1 AS x FROM questions WHERE category_id=? AND text=?', row.id, v.text)) continue;
          db.run('INSERT INTO questions(category_id,points,text,answer,created_at) VALUES(?,?,?,?,?)', row.id, v.points, v.text, v.answer, Date.now());
          addedQ++;
        }
      }
    });
    return sendJson(res, 200, { addedCategories: addedC, addedQuestions: addedQ });
  }
  return sendJson(res, 404, { error: 'غير موجود' });
}

// ───────────── الخادم ─────────────
const server = http.createServer(async (req, res) => {
  secHeaders(res);
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof GameError) return sendJson(res, 400, { error: e.message });
    console.error(e);
    if (!res.headersSent) sendJson(res, 500, { error: 'خطأ في الخادم' });
  }
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return socket.destroy(); }
  if (url.pathname !== '/ws') { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  const room = mgr.getRoom(url.searchParams.get('room'));
  const token = url.searchParams.get('token') || '';
  const player = room && room.players.find((x) => x.token === token);
  if (!player) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  if (mgr.stats().connections > 3000) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
  const ws = wsLib.accept(req, socket, head);
  if (!ws) return;
  ws.onmessage = (txt) => mgr.onMessage(room, player, ws, txt);
  ws.onclose = (code) => mgr.detach(room, player, ws, code);
  mgr.attach(room, player, ws);
});

const tickTimer = setInterval(() => mgr.tick(), 2000);
const gcTimer = setInterval(() => { try { mgr.gc(); } catch (e) { console.error(e); } }, 10 * 60 * 1000);
tickTimer.unref(); gcTimer.unref();
try { mgr.gc(); } catch (e) { console.error(e); }

function shutdown() {
  console.log('\nجارٍ الإغلاق وحفظ الحالة...');
  clearInterval(tickTimer); clearInterval(gcTimer);
  try { mgr.saveAll(); db.close(); } catch (e) { console.error(e); }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, BIND, () => {
  const q = db.get('SELECT COUNT(*) AS n FROM questions').n;
  const c = db.get('SELECT COUNT(*) AS n FROM categories').n;
  console.log(`تحدي المعلومات يعمل على http://${BIND === '0.0.0.0' ? 'localhost' : BIND}:${PORT}  (${c} تصنيفاً، ${q} سؤالاً)`);
});

module.exports = { server, mgr, db };
