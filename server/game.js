'use strict';
// منطق اللعبة كاملاً: الغرف، الأدوار، الصلاحيات، الأسئلة، السرقة، المؤقت، النقاط، الحضور.
// كل عملية يتحقق منها الخادم بنفسه، والإجابات الصحيحة لا تغادر الخادم إلا إلى المشرف.
const crypto = require('node:crypto');

const ROWS = [200, 200, 400, 400, 600, 600];
const LEVELS = [200, 400, 600];
const MAX_PLAYERS = 40;
const HB_TIMEOUT = 20000; // لا نبض لمدة 20 ثانية = انقطاع
const GRACE = 45000; // مهلة العودة قبل اعتبار اللاعب غادر/غير متصل
const CHAT_KEEP = 100;

class GameError extends Error {}
const bad = (m) => { throw new GameError(m); };

const now = () => Date.now();
const rid = (n = 6) => crypto.randomBytes(n).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const rnd = (n) => crypto.randomInt(n);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clean = (s, max) => String(s ?? '')
  .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

function createManager(db) {
  const rooms = new Map();
  const dirty = new Set();
  let flushTimer = null;

  // ───────────────────────── الحفظ ─────────────────────────
  function persist(room) {
    dirty.add(room.code);
    if (!flushTimer) { flushTimer = setTimeout(flush, 120); flushTimer.unref?.(); }
  }
  function saveRoom(r) {
    r.updatedAt = now();
    const state = JSON.stringify(r, (k, v) => (k.startsWith('_') ? undefined : v));
    db.run(
      `INSERT INTO rooms(code,state,phase,created_at,updated_at) VALUES(?,?,?,?,?)
       ON CONFLICT(code) DO UPDATE SET state=excluded.state, phase=excluded.phase, updated_at=excluded.updated_at`,
      r.code, state, r.phase, r.createdAt, r.updatedAt
    );
  }
  function saveAll() {
    for (const r of rooms.values()) { try { saveRoom(r); } catch (e) { console.error('save failed', e); } }
    dirty.clear();
  }
  function flush() {
    flushTimer = null;
    for (const code of dirty) { const r = rooms.get(code); if (r) { try { saveRoom(r); } catch (e) { console.error('save failed', e); } } }
    dirty.clear();
  }
  function ev(room, type, data) {
    try { db.run('INSERT INTO events(room,ts,type,data) VALUES(?,?,?,?)', room.code, now(), type, data ? JSON.stringify(data) : null); } catch (e) { console.error(e); }
  }

  function hydrate(r) {
    r._conns = new Map();
    r._chat = [[], []];
    for (const p of r.players) if (p.conn === 'online' || p.conn === 'dropped') p.conn = 'offline';
    for (const t of [0, 1]) {
      r._chat[t] = db.all('SELECT id,player_id AS pid,name,text,suggest,ts FROM chat WHERE room=? AND team=? ORDER BY id DESC LIMIT ?', r.code, t, CHAT_KEEP).reverse();
    }
    schedule(r);
    return r;
  }
  function getRoom(code) {
    code = String(code || '');
    if (rooms.has(code)) return rooms.get(code);
    const row = db.get('SELECT state FROM rooms WHERE code=?', code);
    if (!row) return null;
    const r = hydrate(JSON.parse(row.state));
    rooms.set(code, r);
    return r;
  }

  // ───────────────────────── الإنشاء والانضمام ─────────────────────────
  function newCode() {
    for (let i = 0; i < 50; i++) {
      const c = String(100000 + rnd(900000));
      if (!rooms.has(c) && !db.get('SELECT 1 AS x FROM rooms WHERE code=?', c)) return c;
    }
    bad('تعذر إنشاء رمز للغرفة، حاول مرة أخرى');
  }
  function newPlayer(name, isHost) {
    return { id: rid(4), name, token: newToken(), team: null, isHost: !!isHost, joinedAt: now(), lastSeen: now(), conn: 'offline', disconnects: 0, sessions: [], dropAt: null, dropKind: null };
  }
  function cleanName(n) {
    const s = clean(n, 24);
    if (s.length < 1) bad('اكتب اسمك');
    return s;
  }

  function createRoom({ name, mode }) {
    name = cleanName(name);
    const host = newPlayer(name, true);
    const room = {
      v: 1, code: newCode(), createdAt: now(), updatedAt: now(),
      phase: 'lobby', paused: false, round: 1,
      settings: { mode: mode === 'host_player' ? 'host_player' : 'host_only', steal: true, timer: 0, first: '0', teamNames: ['الفريق الأول', 'الفريق الثاني'] },
      players: [host], chiefs: [null, null],
      categories: [], draft: [[], []], boards: null,
      turn: 0, q: null, scores: [0, 0], scoreLog: [], qlog: [], usedQids: [],
      presenceLog: [], tb: null, tie: false, winner: null, byTiebreak: false,
      _conns: new Map(), _chat: [[], []],
    };
    rooms.set(room.code, room);
    ev(room, 'room_created', { host: name, mode: room.settings.mode });
    saveRoom(room);
    return { room, player: host };
  }

  function joinRoom(code, { name, token }) {
    const room = getRoom(code);
    if (!room) bad('الغرفة غير موجودة، تأكد من الرمز');
    if (token) {
      const p = room.players.find((x) => x.token === token);
      if (p) return { room, player: p };
    }
    name = cleanName(name);
    const same = room.players.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (same) {
      if (same.isHost) bad('هذا الاسم محجوز للمشرف');
      if (same.conn === 'online') bad('هذا الاسم مستخدم الآن داخل الغرفة، اختر اسماً آخر');
      same.token = newToken(); // استعادة هوية لاعب غير متصل
      ev(room, 'reclaim', { name });
      persist(room);
      return { room, player: same };
    }
    if (room.players.length >= MAX_PLAYERS) bad('الغرفة ممتلئة');
    const p = newPlayer(name, false);
    room.players.push(p);
    ev(room, 'join', { name });
    persist(room);
    return { room, player: p };
  }

  function roomInfo(code) {
    const r = getRoom(code);
    if (!r) return null;
    return { exists: true, phase: r.phase, players: r.players.length, hostName: r.players.find((x) => x.isHost)?.name };
  }

  // ───────────────────────── الإرسال ─────────────────────────
  const connsOf = (room, p) => room._conns.get(p.id);
  function sendPlayer(room, p, obj) {
    const set = connsOf(room, p);
    if (!set || !set.size) return;
    const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
    for (const ws of set) ws.send(s);
  }
  function broadcast(room) {
    for (const p of room.players) {
      const set = connsOf(room, p);
      if (!set || !set.size) continue;
      const s = JSON.stringify({ t: 'state', s: viewFor(room, p) });
      for (const ws of set) ws.send(s);
    }
  }
  function fx(room, obj) {
    const s = JSON.stringify({ t: 'fx', ...obj });
    for (const set of room._conns.values()) for (const ws of set) ws.send(s);
  }
  const host = (room) => room.players.find((x) => x.isHost);
  const teamName = (room, t) => room.settings.teamNames[t];

  // ───────────────────────── العروض (ما يراه كل مستخدم) ─────────────────────────
  function viewFor(room, p) {
    const isHost = p.isHost;
    const h = host(room);
    const v = {
      code: room.code, phase: room.phase, paused: room.paused, now: now(), round: room.round,
      settings: room.settings,
      me: { id: p.id, name: p.name, team: p.team, host: isHost, chief: room.chiefs.includes(p.id) },
      hostOnline: h.conn === 'online',
      players: room.players.map((x) => ({ id: x.id, name: x.name, team: x.team, host: x.isHost, chief: room.chiefs.includes(x.id) })),
      chiefs: room.chiefs,
      cats: room.categories,
      draft: room.draft,
      boards: room.boards && room.boards.map((b) => b.map((col) => ({
        catId: col.catId, name: col.name, icon: col.icon,
        cells: col.cells.map((c) => ({ id: c.id, points: c.points, used: c.used, result: c.result, by: c.by })),
      }))),
      turn: room.turn, scores: room.scores, scoreLog: room.scoreLog.slice(-80),
      q: viewQ(room, p), tb: viewTb(room, p),
      winner: room.winner, tie: room.tie, byTiebreak: room.byTiebreak,
    };
    if (isHost || room.phase === 'finished') v.qlog = room.qlog;
    if (isHost) {
      v.presence = room.players.map((x) => ({
        id: x.id, name: x.name, team: x.team, host: x.isHost, chief: room.chiefs.includes(x.id),
        conn: x.conn, dropKind: x.dropKind, joinedAt: x.joinedAt, lastSeen: x.conn === 'online' ? now() : x.lastSeen,
        disconnects: x.disconnects, sessions: x.sessions.slice(-30),
      }));
      v.presenceLog = room.presenceLog.slice(-120);
    }
    return v;
  }

  function viewQ(room, p) {
    const q = room.q;
    if (!q) return null;
    const isHost = p.isHost;
    const done = q.revealed;
    const sees = isHost || done || p.team === q.activeTeam || p.team === q.team;
    return {
      id: q.id, cellId: q.cellId, team: q.team, catName: q.catName, icon: q.icon, points: q.points,
      stage: q.stage, activeTeam: q.activeTeam, revealed: q.revealed, result: q.result,
      text: sees ? q.text : null,
      answer: isHost || done ? q.answer : null,
      submitted: q.submitted.map((s, t) => (!s ? null : (isHost || done || p.team === t) ? { text: s.text, by: s.byName, ts: s.ts } : { sent: true })),
      timer: q.timer ? { durMs: q.timer.durMs, running: q.timer.running, endsAt: q.timer.endsAt, remainMs: q.timer.remainMs, up: q.timer.up } : null,
    };
  }
  function viewTb(room, p) {
    const tb = room.tb;
    if (!tb) return null;
    const isHost = p.isHost;
    const open = room.phase === 'tiebreak';
    return {
      catName: tb.catName, round: tb.round,
      text: isHost || p.team != null || !open ? tb.text : null,
      answer: isHost || tb.revealed ? tb.answer : null,
      submitted: tb.submitted.map((s, t) => (!s ? null : (isHost || tb.revealed || p.team === t) ? { text: s.text, by: s.byName } : { sent: true })),
    };
  }

  // ───────────────────────── الحضور والاتصال ─────────────────────────
  const POS = { join: 'good', back: 'good', drop: 'warn', closed: 'warn', left: 'bad', gone: 'bad', offline: 'bad' };
  function presenceEvent(room, p, kind) {
    const tl = p.team == null ? 'بدون فريق' : teamName(room, p.team);
    const who = `اللاعب ${p.name} من ${tl}`;
    const text = {
      join: `دخل ${p.name} إلى الغرفة`,
      back: `${who} عاد إلى اللعبة`,
      drop: `${who} انقطع اتصاله`,
      closed: `${who} أغلق الصفحة (قد يعود خلال لحظات)`,
      left: `${who} غادر اللعبة`,
      gone: `${who} غادر اللعبة (أغلق التطبيق ولم يعد)`,
      offline: `${who} غير متصل منذ أكثر من ${GRACE / 1000} ثانية`,
    }[kind];
    const ts = now();
    p.sessions.push({ ts, ev: kind });
    if (p.sessions.length > 60) p.sessions.shift();
    room.presenceLog.push({ ts, pid: p.id, name: p.name, team: p.team, kind, text });
    if (room.presenceLog.length > 300) room.presenceLog.shift();
    ev(room, 'presence_' + kind, { name: p.name, team: p.team });
    if (!p.isHost) {
      const h = host(room);
      sendPlayer(room, h, { t: 'alert', kind: POS[kind], text: 'تنبيه: ' + text, ts, pid: p.id });
    }
  }

  function attach(room, p, ws) {
    let set = room._conns.get(p.id);
    if (!set) room._conns.set(p.id, (set = new Set()));
    const was = p.conn;
    set.add(ws);
    ws.pid = p.id;
    ws.lastHb = now();
    p.lastSeen = now();
    if (was !== 'online') {
      const first = p.sessions.length === 0;
      p.conn = 'online';
      p.dropAt = null;
      p.dropKind = null;
      presenceEvent(room, p, first ? 'join' : 'back');
    }
    ws.send({ t: 'hello', me: { id: p.id, name: p.name, host: p.isHost }, code: room.code });
    ws.send({ t: 'chatlog', logs: chatLogsFor(room, p) });
    persist(room);
    broadcast(room);
  }

  function detach(room, p, ws, code) {
    const set = room._conns.get(p.id);
    if (!set || !set.delete(ws)) return;
    if (set.size) return;
    room._conns.delete(p.id);
    if (p.conn === 'left') return;
    p.lastSeen = now();
    p.dropAt = now();
    p.conn = 'dropped';
    if (code === 1000 || code === 1001) {
      p.dropKind = 'closed';
      presenceEvent(room, p, 'closed');
    } else {
      p.dropKind = 'lost';
      p.disconnects++;
      presenceEvent(room, p, 'drop');
    }
    persist(room);
    broadcast(room);
  }

  function leave(room, p) {
    p.conn = 'left';
    p.lastSeen = now();
    p.dropKind = 'left';
    presenceEvent(room, p, 'left');
    const set = room._conns.get(p.id);
    room._conns.delete(p.id);
    if (set) for (const ws of set) ws.close(1000);
    persist(room);
    broadcast(room);
  }

  // مراقبة النبض ومهلة العودة، تُستدعى كل ثانيتين
  function tick() {
    const t = now();
    for (const room of rooms.values()) {
      let changed = false;
      for (const p of room.players) {
        const set = room._conns.get(p.id);
        if (set && set.size) {
          for (const ws of [...set]) if (t - ws.lastHb > HB_TIMEOUT) ws.terminate();
        } else if (p.conn === 'dropped' && t - p.dropAt > GRACE) {
          if (p.dropKind === 'closed') { p.conn = 'left'; presenceEvent(room, p, 'gone'); }
          else { p.conn = 'offline'; presenceEvent(room, p, 'offline'); }
          changed = true;
        }
      }
      if (changed) { persist(room); broadcast(room); }
    }
  }

  function gc() {
    const cutoff = now() - 2 * 3600 * 1000;
    for (const [code, r] of rooms) {
      if (r._conns.size === 0 && r.updatedAt < cutoff) { saveRoom(r); rooms.delete(code); }
    }
    const old = now() - 14 * 86400 * 1000;
    const dead = db.all('SELECT code FROM rooms WHERE updated_at<?', old);
    for (const { code } of dead) {
      db.run('DELETE FROM rooms WHERE code=?', code);
      db.run('DELETE FROM chat WHERE room=?', code);
      db.run('DELETE FROM events WHERE room=?', code);
    }
  }

  // ───────────────────────── المحادثة ─────────────────────────
  function chatLogsFor(room, p) {
    const logs = {};
    if (p.isHost && room.settings.mode === 'host_only') { logs[0] = room._chat[0]; logs[1] = room._chat[1]; }
    else if (p.team != null) logs[p.team] = room._chat[p.team];
    return logs;
  }
  function pushChatlog(room, p) { sendPlayer(room, p, { t: 'chatlog', logs: chatLogsFor(room, p) }); }
  function chatAudience(room, team) {
    return room.players.filter((x) => x.team === team || (x.isHost && room.settings.mode === 'host_only'));
  }

  // ───────────────────────── المؤقت ─────────────────────────
  function makeTimer(room) {
    const s = room.settings.timer;
    if (!s) return null;
    const t = { durMs: s * 1000, running: false, endsAt: null, remainMs: s * 1000, up: false };
    return t;
  }
  function tStart(room) {
    const q = room.q;
    if (!q || !q.timer) return;
    const t = q.timer;
    if (t.remainMs <= 0) t.remainMs = t.durMs;
    t.up = false; t.running = true; t.endsAt = now() + t.remainMs;
    schedule(room);
  }
  function tStop(room) {
    const q = room.q;
    clearTimeout(room._tm);
    if (!q || !q.timer || !q.timer.running) return;
    const t = q.timer;
    t.remainMs = Math.max(0, t.endsAt - now());
    t.running = false; t.endsAt = null;
  }
  function schedule(room) {
    clearTimeout(room._tm);
    const q = room.q;
    if (!q || !q.timer || !q.timer.running) return;
    const ms = Math.max(0, q.timer.endsAt - now());
    room._tm = setTimeout(() => expire(room, q.id), ms + 30);
    room._tm.unref?.();
  }
  function expire(room, qid) {
    const q = room.q;
    if (!q || q.id !== qid || !q.timer || !q.timer.running) return;
    if (now() < q.timer.endsAt - 10) return schedule(room);
    q.timer.running = false; q.timer.remainMs = 0; q.timer.up = true; q.timer.endsAt = null;
    fx(room, { kind: 'timeup', team: q.activeTeam });
    persist(room);
    broadcast(room);
  }

  // ───────────────────────── مساعدات اللعبة ─────────────────────────
  const isChief = (room, p) => p.team != null && room.chiefs[p.team] === p.id;
  const needHost = (p) => { if (!p.isHost) bad('هذه العملية للمشرف فقط'); };
  const needChief = (room, p) => { if (!isChief(room, p)) bad('هذه العملية لرئيس الفريق فقط'); };
  const needPhase = (room, ...ph) => { if (!ph.includes(room.phase)) bad('هذه العملية غير متاحة في هذه المرحلة'); };
  const findP = (room, id) => room.players.find((x) => x.id === id) || bad('اللاعب غير موجود');
  const teamIdx = (v) => { const t = Number(v); if (t !== 0 && t !== 1) bad('فريق غير صحيح'); return t; };

  function checkEnough(c) {
    const rows = db.all('SELECT points, COUNT(*) AS n FROM questions WHERE category_id=? AND active=1 GROUP BY points', c.id);
    for (const lv of LEVELS) {
      const n = rows.find((r) => r.points === lv)?.n || 0;
      if (n < 2) bad(`التصنيف «${c.name}» لا يحتوي على سؤالين على الأقل بقيمة ${lv}`);
    }
  }

  function addScore(room, team, delta, reason, kind, by) {
    room.scores[team] += delta;
    room.scoreLog.push({ id: rid(3), ts: now(), team, delta, total: room.scores[team], reason, kind, by });
    ev(room, 'score', { team, delta, reason, kind });
  }

  function remaining(room, team) {
    return room.boards[team].reduce((n, col) => n + col.cells.filter((c) => !c.used).length, 0);
  }

  function buildBoards(room) {
    const used = new Set(room.usedQids);
    const boards = [[], []];
    for (const team of [0, 1]) {
      for (const catId of room.draft[team]) {
        const cat = room.categories.find((c) => c.id === catId);
        const cells = [];
        for (const pts of LEVELS) {
          const pool = db.all('SELECT id,text,answer FROM questions WHERE category_id=? AND points=? AND active=1', catId, pts);
          const fresh = shuffle(pool.filter((x) => !used.has(x.id)));
          let pick = fresh.slice(0, 2);
          if (pick.length < 2) {
            const rest = shuffle(pool.filter((x) => !pick.some((y) => y.id === x.id)));
            pick = pick.concat(rest.slice(0, 2 - pick.length));
          }
          if (pick.length < 2) bad(`التصنيف «${cat.name}» لا يحتوي على أسئلة كافية`);
          pick.forEach((r) => { used.add(r.id); room.usedQids.push(r.id); });
          pick.forEach((r, i) => cells.push({ pts, r, i }));
        }
        const col = boards[team].length;
        boards[team].push({
          catId, name: cat.name, icon: cat.icon,
          cells: cells.map((c, row) => ({ id: `${team}.${col}.${row}`, points: c.pts, qid: c.r.id, text: c.r.text, answer: c.r.answer, used: false, result: null, by: null })),
        });
      }
    }
    room.boards = boards;
  }

  function checkDraftDone(room) {
    if (room.draft[0].length === 3 && room.draft[1].length === 3) {
      buildBoards(room);
      room.phase = 'playing';
      ev(room, 'draft_done', { draft: room.draft });
      fx(room, { kind: 'start' });
    }
  }

  function findCell(room, team, id) {
    for (const col of room.boards[team]) for (const c of col.cells) if (c.id === id) return { col, cell: c };
    return null;
  }

  function openQuestion(room, team, col, cell) {
    cell.used = true;
    room.q = {
      id: rid(4), cellId: cell.id, team, catId: col.catId, catName: col.name, icon: col.icon, points: cell.points,
      qid: cell.qid, text: cell.text, answer: cell.answer,
      stage: 'answer', activeTeam: team, submitted: [null, null], revealed: false, result: null,
      timer: makeTimer(room), startedAt: now(),
    };
    tStart(room);
    ev(room, 'pick', { team, cell: cell.id, points: cell.points, cat: col.name });
    fx(room, { kind: 'pick', team, points: cell.points });
  }

  function resolve(room, outcome, scoreTeam) {
    const q = room.q;
    if (!q || q.stage === 'result') bad('تم اعتماد هذا السؤال مسبقاً');
    tStop(room);
    q.stage = 'result';
    q.revealed = true;
    const pts = scoreTeam != null ? q.points : 0;
    q.result = { outcome, team: scoreTeam, points: pts };
    if (scoreTeam != null) addScore(room, scoreTeam, pts, `${q.catName} - ${q.points}`, 'question', 'host');
    const found = findCell(room, q.team, q.cellId);
    if (found) {
      found.cell.result = outcome === 'correct' ? 'correct' : outcome === 'stolen_correct' ? 'stolen' : (outcome === 'wrong' || outcome === 'stolen_wrong') ? 'wrong' : 'skipped';
      found.cell.by = scoreTeam;
    }
    room.qlog.push({
      ts: now(), team: q.team, catName: q.catName, points: q.points, text: q.text, answer: q.answer,
      submitted: q.submitted.map((s) => (s ? { text: s.text, by: s.byName } : null)), outcome, scoredTeam: scoreTeam,
    });
    ev(room, 'resolve', { qid: q.qid, outcome, scoreTeam, points: pts });
    const kind = outcome === 'correct' || outcome === 'stolen_correct' ? 'correct' : outcome === 'ended' ? 'ended' : 'wrong';
    fx(room, { kind, team: scoreTeam ?? q.activeTeam, points: pts });
  }

  function advance(room) {
    room.q = null;
    clearTimeout(room._tm);
    const left = [remaining(room, 0), remaining(room, 1)];
    if (!left[0] && !left[1]) return finish(room);
    let nxt = 1 - room.turn;
    if (!left[nxt]) nxt = room.turn;
    room.turn = nxt;
  }

  function computeWinner(room) {
    const [a, b] = room.scores;
    if (room.byTiebreak && a === b) return;
    room.byTiebreak = false;
    room.tie = a === b;
    room.winner = a === b ? null : a > b ? 0 : 1;
  }
  function finish(room) {
    room.phase = 'finished';
    room.finishedAt = now();
    computeWinner(room);
    ev(room, 'finish', { scores: room.scores, winner: room.winner });
    fx(room, { kind: room.tie ? 'tie' : 'win', team: room.winner });
  }

  function newTiebreakQuestion(room) {
    const used = new Set(room.usedQids);
    const ids = room.categories.map((c) => c.id);
    let pool = [];
    if (ids.length) pool = db.all(`SELECT q.id,q.text,q.answer,c.name FROM questions q JOIN categories c ON c.id=q.category_id WHERE q.active=1 AND c.active=1 AND q.points=600 AND q.category_id IN (${ids.map(() => '?').join(',')})`, ...ids);
    pool = pool.filter((x) => !used.has(x.id));
    if (!pool.length) pool = db.all('SELECT q.id,q.text,q.answer,c.name FROM questions q JOIN categories c ON c.id=q.category_id WHERE q.active=1 AND c.active=1 AND q.points=600').filter((x) => !used.has(x.id));
    if (!pool.length) bad('لا توجد أسئلة كافية للسؤال الفاصل');
    const r = pool[rnd(pool.length)];
    room.usedQids.push(r.id);
    room.tb = { qid: r.id, text: r.text, answer: r.answer, catName: r.name, round: (room.tb?.round || 0) + 1, submitted: [null, null], revealed: false };
  }

  // ───────────────────────── العمليات ─────────────────────────
  const A = {
    // ── الإعداد (المشرف) ──
    settings(room, p, m) {
      needHost(p);
      const s = room.settings;
      if (m.mode !== undefined) {
        if (room.phase !== 'lobby') bad('لا يمكن تغيير وضع المشرف بعد بدء المسابقة');
        s.mode = m.mode === 'host_player' ? 'host_player' : 'host_only';
        if (s.mode === 'host_only' && p.team != null) {
          if (room.chiefs[p.team] === p.id) room.chiefs[p.team] = null;
          p.team = null;
        }
        pushChatlog(room, p);
      }
      if (m.steal !== undefined) s.steal = !!m.steal;
      if (m.timer !== undefined) {
        const t = Number(m.timer);
        if (![0, 30, 45, 60].includes(t)) bad('قيمة المؤقت غير صحيحة');
        s.timer = t;
      }
      if (m.first !== undefined) s.first = ['0', '1', 'random'].includes(String(m.first)) ? String(m.first) : '0';
      if (Array.isArray(m.teamNames)) for (const i of [0, 1]) { const n = clean(m.teamNames[i], 24); if (n) s.teamNames[i] = n; }
    },
    setCats(room, p, m) {
      needHost(p); needPhase(room, 'lobby');
      const ids = [...new Set((Array.isArray(m.ids) ? m.ids : []).map(Number))].filter(Number.isInteger);
      if (ids.length > 6) bad('الحد الأقصى 6 تصنيفات');
      room.categories = ids.map((id) => {
        const c = db.get('SELECT id,name,icon FROM categories WHERE id=? AND active=1', id);
        if (!c) bad('تصنيف غير موجود');
        checkEnough(c);
        return { id: c.id, name: c.name, icon: c.icon };
      });
    },
    assign(room, p, m) {
      needHost(p);
      needPhase(room, 'lobby', 'draft', 'playing');
      const x = findP(room, m.pid);
      const t = m.team === null || m.team === undefined ? null : teamIdx(m.team);
      if (x.isHost && room.settings.mode === 'host_only' && t !== null) bad('المشرف في وضع «مشرف فقط»');
      if (room.phase === 'playing' && x.team != null) bad('لا يمكن نقل لاعب أثناء المسابقة');
      if (x.team != null && room.chiefs[x.team] === x.id && x.team !== t) room.chiefs[x.team] = null;
      x.team = t;
      pushChatlog(room, x);
    },
    setChief(room, p, m) {
      needHost(p);
      if (room.phase === 'finished') bad('انتهت المسابقة');
      const t = teamIdx(m.team);
      if (m.pid === null) { room.chiefs[t] = null; return; }
      const x = findP(room, m.pid);
      if (x.team !== t) bad('اللاعب ليس في هذا الفريق');
      room.chiefs[t] = x.id;
      ev(room, 'chief', { team: t, name: x.name });
    },
    autoBalance(room, p) {
      needHost(p); needPhase(room, 'lobby');
      const free = shuffle(room.players.filter((x) => x.team == null && !(x.isHost && room.settings.mode === 'host_only')));
      const cnt = [0, 1].map((t) => room.players.filter((x) => x.team === t).length);
      for (const x of free) { const t = cnt[0] <= cnt[1] ? 0 : 1; x.team = t; cnt[t]++; pushChatlog(room, x); }
    },
    kick(room, p, m) {
      needHost(p);
      const x = findP(room, m.pid);
      if (x.isHost) bad('لا يمكن إزالة المشرف');
      room.chiefs = room.chiefs.map((c) => (c === x.id ? null : c));
      room.players = room.players.filter((y) => y.id !== x.id);
      const set = room._conns.get(x.id);
      room._conns.delete(x.id);
      if (set) for (const ws of set) { ws.send({ t: 'kicked' }); ws.close(1000); }
      ev(room, 'kick', { name: x.name });
    },
    start(room, p) {
      needHost(p); needPhase(room, 'lobby');
      if (room.categories.length !== 6) bad('اختر 6 تصنيفات أولاً');
      for (const t of [0, 1]) {
        if (!room.chiefs[t]) bad(`عيّن رئيساً لـ ${teamName(room, t)}`);
      }
      room.draft = [[], []]; room.boards = null; room.q = null; room.tb = null;
      room.scores = [0, 0]; room.scoreLog = []; room.qlog = [];
      room.winner = null; room.tie = false; room.byTiebreak = false; room.paused = false;
      const f = room.settings.first;
      room.turn = f === 'random' ? rnd(2) : Number(f);
      room.phase = 'draft';
      ev(room, 'start', { round: room.round });
      fx(room, { kind: 'draft' });
    },
    toLobby(room, p) {
      needHost(p); needPhase(room, 'draft');
      room.phase = 'lobby'; room.draft = [[], []];
    },

    // ── اختيار التصنيفات ──
    draftPick(room, p, m) {
      needPhase(room, 'draft'); needChief(room, p);
      const t = p.team, id = Number(m.catId);
      if (!room.categories.some((c) => c.id === id)) bad('تصنيف غير متاح');
      if (room.draft[1 - t].includes(id)) bad('هذا التصنيف اختاره الفريق الآخر');
      if (room.draft[t].includes(id)) return;
      if (room.draft[t].length >= 3) bad('اخترتم 3 تصنيفات بالفعل، ألغوا واحداً لتبديله');
      room.draft[t].push(id);
      checkDraftDone(room);
    },
    draftUnpick(room, p, m) {
      needPhase(room, 'draft'); needChief(room, p);
      room.draft[p.team] = room.draft[p.team].filter((x) => x !== Number(m.catId));
    },
    draftAssign(room, p, m) {
      needHost(p); needPhase(room, 'draft');
      const id = Number(m.catId);
      if (!room.categories.some((c) => c.id === id)) bad('تصنيف غير متاح');
      room.draft = room.draft.map((a) => a.filter((x) => x !== id));
      if (m.team !== null && m.team !== undefined) {
        const t = teamIdx(m.team);
        if (room.draft[t].length >= 3) bad('هذا الفريق أكمل 3 تصنيفات');
        room.draft[t].push(id);
      }
      checkDraftDone(room);
    },
    draftAuto(room, p) {
      needHost(p); needPhase(room, 'draft');
      const taken = new Set([...room.draft[0], ...room.draft[1]]);
      const free = shuffle(room.categories.map((c) => c.id).filter((id) => !taken.has(id)));
      for (const id of free) {
        const t = room.draft[0].length <= room.draft[1].length ? (room.draft[0].length < 3 ? 0 : 1) : (room.draft[1].length < 3 ? 1 : 0);
        if (room.draft[t].length < 3) room.draft[t].push(id);
      }
      checkDraftDone(room);
    },

    // ── سير الأسئلة ──
    pickCell(room, p, m) {
      needPhase(room, 'playing'); needChief(room, p);
      if (room.paused) bad('المسابقة متوقفة مؤقتاً');
      if (room.q) bad('يوجد سؤال قيد الإجابة');
      if (room.turn !== p.team) bad('ليس دور فريقكم');
      const f = findCell(room, p.team, String(m.cellId));
      if (!f) bad('خانة غير موجودة');
      if (f.cell.used) bad('هذا السؤال مستخدم');
      openQuestion(room, p.team, f.col, f.cell);
    },
    submit(room, p, m) {
      needPhase(room, 'playing'); needChief(room, p);
      if (room.paused) bad('المسابقة متوقفة مؤقتاً');
      const q = room.q;
      if (!q) bad('لا يوجد سؤال حالياً');
      if (!['answer', 'review', 'steal', 'steal_review'].includes(q.stage)) bad('لا يمكن إرسال إجابة الآن');
      if (q.activeTeam !== p.team) bad('ليس دور فريقكم بالإجابة');
      if (q.timer && (q.timer.up || (q.timer.running && now() > q.timer.endsAt + 300))) bad('انتهى الوقت، بانتظار المشرف');
      const text = clean(m.text, 200);
      if (!text) bad('اكتب الإجابة أولاً');
      q.submitted[p.team] = { text, byName: p.name, by: p.id, ts: now() };
      q.stage = q.stage.startsWith('steal') ? 'steal_review' : 'review';
      tStop(room);
      ev(room, 'submit', { team: p.team, text });
      fx(room, { kind: 'submit', team: p.team });
    },
    judge(room, p, m) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q) bad('لا يوجد سؤال حالياً');
      if (q.stage === 'result') bad('تم اعتماد هذا السؤال مسبقاً');
      const stealing = q.stage === 'steal' || q.stage === 'steal_review';
      if (m.v === 'correct') {
        if (stealing) resolve(room, 'stolen_correct', q.activeTeam);
        else resolve(room, 'correct', q.team);
      } else if (m.v === 'wrong') {
        if (stealing) resolve(room, 'stolen_wrong', null);
        else if (q.stage === 'wrong') bad('الإجابة محسوبة خاطئة بالفعل');
        else if (room.settings.steal) {
          tStop(room);
          q.stage = 'wrong';
          fx(room, { kind: 'wrong', team: q.team, points: 0 });
        } else resolve(room, 'wrong', null);
      } else bad('قرار غير صحيح');
    },
    openSteal(room, p) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q || q.stage !== 'wrong') bad('فرصة السرقة تُفتح بعد اعتماد إجابة خاطئة');
      if (!room.settings.steal) bad('خاصية السرقة معطّلة');
      q.stage = 'steal';
      q.activeTeam = 1 - q.team;
      q.timer = makeTimer(room);
      tStart(room);
      ev(room, 'steal_open', { to: q.activeTeam });
      fx(room, { kind: 'steal', team: q.activeTeam });
    },
    endQ(room, p) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q) bad('لا يوجد سؤال حالياً');
      if (q.stage === 'result') bad('تم إنهاء السؤال مسبقاً');
      if (q.stage === 'wrong') resolve(room, 'wrong', null);
      else if (q.stage === 'steal' || q.stage === 'steal_review') resolve(room, 'stolen_wrong', null);
      else resolve(room, 'ended', null);
    },
    reveal(room, p) {
      needHost(p); needPhase(room, 'playing');
      if (!room.q) bad('لا يوجد سؤال حالياً');
      room.q.revealed = true;
    },
    skipQ(room, p) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q || q.stage === 'result') bad('لا يوجد سؤال قيد الإجابة');
      const rows = db.all('SELECT id,text,answer FROM questions WHERE category_id=? AND points=? AND active=1', q.catId, q.points)
        .filter((r) => r.id !== q.qid && !room.usedQids.includes(r.id));
      if (!rows.length) bad('لا يوجد سؤال بديل في هذا التصنيف والمستوى');
      const r = rows[rnd(rows.length)];
      room.usedQids.push(r.id);
      tStop(room);
      Object.assign(q, { qid: r.id, text: r.text, answer: r.answer, stage: 'answer', activeTeam: q.team, submitted: [null, null], revealed: false, timer: makeTimer(room) });
      const f = findCell(room, q.team, q.cellId);
      if (f) Object.assign(f.cell, { qid: r.id, text: r.text, answer: r.answer });
      tStart(room);
      ev(room, 'skip', { newQid: r.id });
      fx(room, { kind: 'pick', team: q.team, points: q.points });
    },
    cancelQ(room, p) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q) bad('لا يوجد سؤال حالياً');
      if (q.stage === 'result') bad('تم اعتماد السؤال، تابع للانتقال');
      tStop(room);
      const f = findCell(room, q.team, q.cellId);
      if (f) { f.cell.used = false; f.cell.result = null; f.cell.by = null; }
      room.q = null;
      ev(room, 'cancel', { cell: q.cellId });
    },
    next(room, p) {
      needHost(p); needPhase(room, 'playing');
      if (!room.q || room.q.stage !== 'result') bad('لم يُحسم السؤال بعد');
      advance(room);
    },
    timer(room, p, m) {
      needHost(p); needPhase(room, 'playing');
      const q = room.q;
      if (!q || q.stage === 'result') bad('لا يوجد سؤال قيد الإجابة');
      const sec = Math.max(5, Math.min(300, Number(m.sec) || 15));
      if (!q.timer && (m.op === 'start' || m.op === 'extend')) {
        const dur = Math.max(5, Math.min(300, Number(m.sec) || 60)) * 1000;
        q.timer = { durMs: dur, running: false, endsAt: null, remainMs: dur, up: false };
        if (m.op === 'extend') q.timer.remainMs = 0;
      }
      const t = q.timer;
      if (!t) bad('المؤقت غير مفعّل');
      if (m.op === 'start') tStart(room);
      else if (m.op === 'stop') tStop(room);
      else if (m.op === 'restart') { t.remainMs = t.durMs; tStart(room); }
      else if (m.op === 'extend') {
        const wasRunning = t.running || t.up;
        if (t.running) t.endsAt += sec * 1000; else t.remainMs += sec * 1000;
        t.up = false;
        if (wasRunning && !t.running) tStart(room); else schedule(room);
      } else bad('أمر غير صحيح');
      ev(room, 'timer', { op: m.op });
    },
    points(room, p, m) {
      needHost(p);
      if (room.phase === 'lobby') bad('لم تبدأ المسابقة بعد');
      const t = teamIdx(m.team);
      const d = Math.trunc(Number(m.delta));
      if (!Number.isFinite(d) || d === 0 || Math.abs(d) > 10000) bad('قيمة النقاط غير صحيحة');
      addScore(room, t, d, clean(m.reason, 60) || (d > 0 ? 'إضافة يدوية' : 'خصم يدوي'), 'manual', p.name);
      if (room.phase === 'finished') computeWinner(room);
    },
    pause(room, p) { needHost(p); needPhase(room, 'draft', 'playing', 'tiebreak'); if (room.paused) return; room.paused = true; room._pausedTimer = !!(room.q?.timer?.running); tStop(room); fx(room, { kind: 'pause' }); },
    resume(room, p) { needHost(p); if (!room.paused) return; room.paused = false; if (room._pausedTimer && room.q) tStart(room); room._pausedTimer = false; fx(room, { kind: 'resume' }); },
    turn(room, p, m) {
      needHost(p); needPhase(room, 'playing');
      if (room.q) bad('أنهِ السؤال الحالي أولاً');
      const t = teamIdx(m.team);
      if (!remaining(room, t)) bad('لا توجد أسئلة متبقية لهذا الفريق');
      room.turn = t;
    },
    endGame(room, p) {
      needHost(p); needPhase(room, 'playing', 'tiebreak');
      if (room.q && room.q.stage !== 'result') resolve(room, 'ended', null);
      room.q = null; clearTimeout(room._tm);
      if (room.phase === 'tiebreak') { room.phase = 'finished'; computeWinner(room); return; }
      finish(room);
    },

    // ── السؤال الفاصل ──
    tiebreak(room, p) {
      needHost(p); needPhase(room, 'finished');
      if (!room.tie) bad('لا يوجد تعادل');
      room.tb = null;
      newTiebreakQuestion(room);
      room.phase = 'tiebreak';
      fx(room, { kind: 'draft' });
    },
    tbSubmit(room, p, m) {
      needPhase(room, 'tiebreak'); needChief(room, p);
      if (room.paused) bad('المسابقة متوقفة مؤقتاً');
      const text = clean(m.text, 200);
      if (!text) bad('اكتب الإجابة أولاً');
      room.tb.submitted[p.team] = { text, byName: p.name };
      fx(room, { kind: 'submit', team: p.team });
    },
    tbJudge(room, p, m) {
      needHost(p); needPhase(room, 'tiebreak');
      if (m.winner === null || m.winner === undefined) {
        newTiebreakQuestion(room); // لا فائز: سؤال فاصل جديد
        fx(room, { kind: 'wrong' });
        return;
      }
      const t = teamIdx(m.winner);
      room.tb.revealed = true;
      room.phase = 'finished';
      room.tie = false; room.byTiebreak = true; room.winner = t;
      fx(room, { kind: 'win', team: t });
    },
    newGame(room, p) {
      needHost(p); needPhase(room, 'finished');
      room.phase = 'lobby'; room.round++;
      room.categories = []; room.draft = [[], []]; room.boards = null; room.q = null; room.tb = null;
      room.scores = [0, 0]; room.scoreLog = []; room.qlog = []; room.winner = null; room.tie = false; room.byTiebreak = false;
      room.paused = false;
      ev(room, 'new_game', { round: room.round });
    },

    // ── المحادثة ──
    chat(room, p, m) {
      if (p.team == null) bad('انضم إلى فريق أولاً لاستخدام المحادثة');
      const t = now();
      if (p._lastChat && t - p._lastChat < 350) bad('مهلاً، رسائلك سريعة جداً');
      p._lastChat = t;
      const text = clean(m.text, 300);
      if (!text) return;
      const msg = { id: rid(4), pid: p.id, name: p.name, text, suggest: m.suggest ? 1 : 0, ts: t };
      db.run('INSERT INTO chat(room,team,player_id,name,text,suggest,ts) VALUES(?,?,?,?,?,?,?)', room.code, p.team, p.id, p.name, text, msg.suggest, t);
      const log = room._chat[p.team];
      log.push(msg);
      if (log.length > CHAT_KEEP) log.shift();
      const s = JSON.stringify({ t: 'chat', team: p.team, m: msg });
      for (const x of chatAudience(room, p.team)) sendPlayer(room, x, s);
      return 'nostate';
    },
  };

  function onMessage(room, p, ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    // حد معدل بسيط لكل اتصال
    const t = now();
    ws.bucket = Math.min(80, (ws.bucket ?? 80) + (t - (ws.bt || t)) / 20);
    ws.bt = t;
    if (ws.bucket < 1) {
      if (!ws.warnAt || t - ws.warnAt > 1000) { ws.warnAt = t; ws.send({ t: 'err', msg: 'عمليات كثيرة في وقت قصير، تمهّل قليلاً' }); }
      return;
    }
    ws.bucket -= 1;

    if (m.t === 'hb') { ws.lastHb = t; p.lastSeen = t; ws.send({ t: 'hb', now: t }); return; }
    if (m.t === 'leave') { leave(room, p); return; }
    if (m.t !== 'act' || typeof m.k !== 'string') return;
    const fn = Object.prototype.hasOwnProperty.call(A, m.k) ? A[m.k] : null;
    if (!fn) return ws.send({ t: 'err', msg: 'عملية غير معروفة' });
    try {
      const r = fn(room, p, m);
      if (r === 'nostate') return;
      persist(room);
      broadcast(room);
    } catch (e) {
      if (e instanceof GameError) ws.send({ t: 'err', msg: e.message });
      else { console.error('action error', m.k, e); ws.send({ t: 'err', msg: 'حدث خطأ غير متوقع' }); }
      broadcast(room);
    }
  }

  function stats() {
    let conns = 0;
    for (const r of rooms.values()) for (const s of r._conns.values()) conns += s.size;
    return { rooms: rooms.size, connections: conns };
  }

  return { createRoom, joinRoom, getRoom, roomInfo, attach, detach, onMessage, tick, gc, flush, saveAll, stats, viewFor, rooms };
}

module.exports = { createManager, GameError, ROWS };
