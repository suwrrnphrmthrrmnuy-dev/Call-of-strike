const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_ROOM_PLAYERS = 8;
const VALID_MAPS = new Set(['dockyard', 'shipdeck', 'desert']);
const VALID_AGENTS = new Set(['jett', 'reyna', 'phoenix', 'sage', 'omen']);
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/var/data') ? '/var/data' : __dirname);
const DATA_FILE = path.join(DATA_DIR, 'accounts.json');
const EMAIL_INDEX_FILE = path.join(DATA_DIR, 'email_accounts.json');
const https = require('https');
const JSONBIN_ID = (process.env.JSONBIN_ID || '').trim();
const JSONBIN_KEY = (process.env.JSONBIN_KEY || '').trim();

let emailAccounts = {};
try {
  if (fs.existsSync(EMAIL_INDEX_FILE)) {
    emailAccounts = JSON.parse(fs.readFileSync(EMAIL_INDEX_FILE, 'utf8')) || {};
  }
} catch (e) { emailAccounts = {}; }

function normEmail(em) {
  return String(em || '').trim().toLowerCase();
}
function isValidEmail(em) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normEmail(em));
}
let _emailSaveTimer = null;
function persistEmailAccounts() {
  if (_emailSaveTimer) return;
  _emailSaveTimer = setTimeout(() => {
    _emailSaveTimer = null;
    try {
      fs.writeFileSync(EMAIL_INDEX_FILE, JSON.stringify(emailAccounts), 'utf8');
    } catch (e) {
      console.error('Failed to write email_accounts.json:', e.message);
    }
    // Optional zero-dep permanent cloud mirror (JSONBin.io)
    if (JSONBIN_ID && JSONBIN_KEY) {
      const payload = JSON.stringify({ emailAccounts, accounts });
      const req = https.request({
        hostname: 'api.jsonbin.io',
        path: `/v3/b/${JSONBIN_ID}`,
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Master-Key': JSONBIN_KEY,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, (res) => { res.resume(); });
      req.on('error', () => {});
      req.write(payload);
      req.end();
    }
  }, 350);
}
// Load from JSONBin on startup if configured (survives Render free-tier wipes!)
if (JSONBIN_ID && JSONBIN_KEY) {
  const req = https.request({
    hostname: 'api.jsonbin.io',
    path: `/v3/b/${JSONBIN_ID}/latest`,
    method: 'GET',
    headers: { 'X-Master-Key': JSONBIN_KEY },
  }, (res) => {
    let raw = '';
    res.on('data', c => raw += c);
    res.on('end', () => {
      try {
        const j = JSON.parse(raw);
        const rec = j.record || j;
        if (rec && rec.emailAccounts && typeof rec.emailAccounts === 'object') {
          emailAccounts = Object.assign({}, rec.emailAccounts, emailAccounts);
          console.log('Loaded permanent cloud email accounts:', Object.keys(emailAccounts).length);
        }
      } catch (e) { console.error('Cloud load parse error:', e.message); }
    });
  });
  req.on('error', (e) => console.error('Cloud load error:', e.message));
  req.end();
}

// accounts: { [uid]: { uid, username, userKey, salt, passHash, token, data, createdAt, updatedAt } }
let accounts = {};
let userIndex = {};
try {
  if (fs.existsSync(DATA_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    accounts = parsed.accounts || {};
    userIndex = {};
    for (const [uid, acc] of Object.entries(accounts)) {
      if (acc && acc.userKey) userIndex[acc.userKey] = uid;
    }
  }
} catch (e) {
  console.error('Failed to load accounts.json:', e.message);
  accounts = {};
  userIndex = {};
}

let _saveTimer = null;
function persistAccounts() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify({ accounts }), 'utf8');
    } catch (e) {
      console.error('Failed to write accounts.json:', e.message);
    }
  }, 400);
}

function makeUid() {
  let uid;
  do {
    uid = 'VS-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  } while (accounts[uid]);
  return uid;
}

function hashPass(pass, salt) {
  return crypto.scryptSync(String(pass || ''), salt, 32).toString('hex');
}

function normUser(u) {
  return String(u || '').trim().toLowerCase().replace(/[^a-z0-9ก-๙_-]/g, '');
}

function cleanMap(m) {
  const s = String(m || 'dockyard').toLowerCase();
  return VALID_MAPS.has(s) ? s : 'dockyard';
}

function cleanAgent(a) {
  const s = String(a || 'jett').toLowerCase();
  return VALID_AGENTS.has(s) ? s : 'jett';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 250_000) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(obj));
}

// roomCode -> { targetScore, mapId, pass, over, players: Map<pid, PlayerState> }
const rooms = new Map();
let nextId = 1;

function makeCode() {
  let c;
  do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(c));
  return c;
}

function send(ws, obj) {
  if (ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

function broadcast(code, obj, exceptId = null) {
  const room = rooms.get(code);
  if (!room) return;
  const raw = JSON.stringify(obj);
  for (const [id, p] of room.players) {
    if (id !== exceptId && p.ws.readyState === 1) {
      try { p.ws.send(raw); } catch {}
    }
  }
}

function calcMatchState(room) {
  const base = room.targetScore;
  const arr = Array.from(room.players.entries()).map(([id, p]) => ({ id, name: p.name, score: p.score || 0 }));
  arr.sort((a, b) => b.score - a.score);
  const top = arr[0] ? arr[0].score : 0;
  const sec = arr[1] ? arr[1].score : 0;
  const deuce = (top >= base - 1 && sec >= base - 1 && (top - sec) < 2);
  const effTarget = Math.max(base, sec + 2);
  let winner = null;
  if (arr.length >= 2 && top >= base && (top - sec) >= 2) {
    winner = arr[0];
  }
  const scores = {};
  const names = {};
  for (const item of arr) {
    scores[item.id] = item.score;
    names[item.id] = item.name;
  }
  return {
    t: 'score',
    scores,
    names,
    baseTarget: base,
    target: effTarget,
    deuce,
    mapId: room.mapId || 'dockyard',
    winnerId: winner ? winner.id : '',
    winnerName: winner ? winner.name : '',
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

    // ==================== GOOGLE EMAIL ACCOUNT (PERMANENT FULL SYNC) ====================
  if (req.method === 'POST' && req.url === '/api/google/login') {
    try {
      const body = await readJsonBody(req);
      const email = normEmail(body.email || '');
      if (!isValidEmail(email)) {
        return sendJson(res, 400, { ok: false, msg: 'กรุณากรอกอีเมล Google ให้ถูกต้อง (เช่น name@gmail.com)' });
      }
      const now = Date.now();
      let acc = emailAccounts[email];
      let isNew = false;
      if (!acc) {
        isNew = true;
        const defaultName = String(body.name || email.split('@')[0] || 'Player').trim().slice(0, 16);
        acc = {
          uid: makeUid(),
          email,
          name: defaultName,
          token: crypto.randomBytes(24).toString('hex'),
          data: body.data || {},
          createdAt: now,
          updatedAt: now,
        };
        emailAccounts[email] = acc;
      } else {
        acc.token = crypto.randomBytes(24).toString('hex');
        acc.updatedAt = now;
        if (!acc.name && body.name) acc.name = String(body.name).trim().slice(0, 16);
      }
      persistEmailAccounts();
      return sendJson(res, 200, {
        ok: true,
        isNew,
        uid: acc.uid,
        email: acc.email,
        name: acc.name,
        token: acc.token,
        data: acc.data || {},
        updatedAt: acc.updatedAt,
        msg: isNew
          ? `สร้างบัญชี Google สำเร็จ! (${acc.email})`
          : `กู้คืนข้อมูลบัญชี ${acc.email} เรียบร้อยแล้ว!`,
      });
    } catch {
      return sendJson(res, 400, { ok: false, msg: 'คำขอเข้าสู่ระบบ Google ไม่ถูกต้อง' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/google/sync') {
    try {
      const body = await readJsonBody(req);
      const email = normEmail(body.email || '');
      if (!isValidEmail(email)) return sendJson(res, 400, { ok: false, msg: 'อีเมลไม่ถูกต้อง' });
      const now = Date.now();
      let acc = emailAccounts[email];
      if (!acc) {
        acc = {
          uid: makeUid(),
          email,
          name: String((body.data && body.data.profile && body.data.profile.name) || email.split('@')[0] || 'Player').slice(0, 16),
          token: body.token || crypto.randomBytes(24).toString('hex'),
          data: {},
          createdAt: now,
          updatedAt: now,
        };
        emailAccounts[email] = acc;
      }
      // Merge cleanly: preserve highest level/kills/matches if client is older
      const prev = acc.data || {};
      const next = body.data || {};
      const prevP = prev.profile || {};
      const nextP = next.profile || {};
      const mergedProfile = Object.assign({}, prevP, nextP, {
        level: Math.max(prevP.level || 1, nextP.level || 1),
        totalKills: Math.max(prevP.totalKills || 0, nextP.totalKills || 0),
        matchesPlayed: Math.max(prevP.matchesPlayed || 0, nextP.matchesPlayed || 0),
        matchesWon: Math.max(prevP.matchesWon || 0, nextP.matchesWon || 0),
      });
      // NEVER overwrite saved non-empty hudPos or xh with empty {} unless explicitly requested
      const hasPrevHud = prev.hudPos && typeof prev.hudPos === 'object' && Object.keys(prev.hudPos).length > 0;
      const hasNextHud = next.hudPos && typeof next.hudPos === 'object' && Object.keys(next.hudPos).length > 0;
      const mergedHud = (!body.forceHudReset && hasPrevHud && !hasNextHud) ? prev.hudPos : (next.hudPos || prev.hudPos || {});
      const mergedXh = (next.xh && Object.keys(next.xh).length > 0) ? next.xh : (prev.xh || next.xh || {});
      acc.data = Object.assign({}, prev, next, { profile: mergedProfile, hudPos: mergedHud, xh: mergedXh });
      if (mergedProfile.name) acc.name = String(mergedProfile.name).slice(0, 16);
      acc.updatedAt = now;
      persistEmailAccounts();
      return sendJson(res, 200, { ok: true, uid: acc.uid, email, updatedAt: now, msg: 'บันทึกข้อมูลขึ้นคลาวด์ถาวรแล้ว' });
    } catch {
      return sendJson(res, 400, { ok: false, msg: 'ไม่สามารถบันทึกข้อมูลได้' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/auth/register') {
    try {
      const body = await readJsonBody(req);
      const display = String(body.username || body.name || '').trim().slice(0, 16);
      const userKey = normUser(display);
      const pass = String(body.password || body.pin || '').trim();
      if (!userKey || userKey.length < 2) return sendJson(res, 400, { ok: false, msg: 'ชื่อผู้ใช้ต้องมีอย่างน้อย 2 ตัวอักษร' });
      if (pass.length < 4) return sendJson(res, 400, { ok: false, msg: 'รหัสผ่านต้องมีอย่างน้อย 4 ตัว' });
      if (userIndex[userKey]) return sendJson(res, 409, { ok: false, msg: 'ชื่อนี้ถูกสมัครแล้ว กรุณากดเข้าสู่ระบบ หรือใช้ชื่ออื่น' });

      const uid = makeUid();
      const salt = crypto.randomBytes(16).toString('hex');
      const passHash = hashPass(pass, salt);
      const token = crypto.randomBytes(24).toString('hex');
      const now = Date.now();
      accounts[uid] = { uid, username: display, userKey, salt, passHash, token, data: body.data || {}, createdAt: now, updatedAt: now };
      userIndex[userKey] = uid;
      persistAccounts();
      return sendJson(res, 200, { ok: true, uid, token, username: display, data: accounts[uid].data, msg: `สมัครสำเร็จ! รหัสเฉพาะของคุณคือ ${uid}` });
    } catch {
      return sendJson(res, 400, { ok: false, msg: 'ข้อมูลสมัครไม่ถูกต้อง' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/auth/login') {
    try {
      const body = await readJsonBody(req);
      const userKey = normUser(body.username || body.name || '');
      const pass = String(body.password || body.pin || '').trim();
      const uid = userIndex[userKey];
      if (!uid || !accounts[uid]) return sendJson(res, 404, { ok: false, msg: 'ไม่พบบัญชีชื่อนี้ กรุณาสมัครรหัสใหม่ก่อน' });
      const acc = accounts[uid];
      if (hashPass(pass, acc.salt) !== acc.passHash) {
        return sendJson(res, 403, { ok: false, msg: 'ชื่อหรือรหัสผ่านไม่ถูกต้อง' });
      }
      acc.token = crypto.randomBytes(24).toString('hex');
      persistAccounts();
      return sendJson(res, 200, { ok: true, uid: acc.uid, token: acc.token, username: acc.username, data: acc.data || {}, msg: `เข้าสู่ระบบสำเร็จ! (${acc.uid}) กู้คืนข้อมูลครบแล้ว` });
    } catch {
      return sendJson(res, 400, { ok: false, msg: 'คำขอเข้าสู่ระบบไม่ถูกต้อง' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/auth/sync') {
    try {
      const body = await readJsonBody(req);
      const uid = String(body.uid || '').trim();
      const token = String(body.token || '').trim();
      const acc = accounts[uid];
      if (!acc || !token || acc.token !== token) {
        return sendJson(res, 403, { ok: false, msg: 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่' });
      }
      acc.data = body.data || {};
      acc.updatedAt = Date.now();
      persistAccounts();
      return sendJson(res, 200, { ok: true, uid, updatedAt: acc.updatedAt, msg: 'ซิงก์ข้อมูลขึ้นบัญชีเรียบร้อยแล้ว' });
    } catch {
      return sendJson(res, 400, { ok: false, msg: 'ไม่สามารถซิงก์ข้อมูลได้' });
    }
  }

  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Call of Strike Online Server OK | Rooms: ${rooms.size} | Accounts: ${Object.keys(accounts).length} | Up: ${Math.round(process.uptime())}s\n`);
});

// perMessageDeflate: false reduces CPU overhead & latency spikes across mobile/distant networks
const wss = new WebSocketServer({
  server,
  perMessageDeflate: false,
  maxPayload: 64 * 1024,
});

// Heartbeat every 20s to detect silent NAT/mobile disconnects cleanly
const hbInterval = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 20000);
wss.on('close', () => clearInterval(hbInterval));

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  const pid = 'p' + (nextId++);
  let curRoom = null;
  let curName = 'Player' + pid.slice(1);
  let curAgent = 'jett';
  let lastStAt = 0;

  send(ws, { t: 'welcome', id: pid, ts: Date.now() });

  function leaveRoom() {
    if (!curRoom) return;
    const room = rooms.get(curRoom);
    if (room) {
      room.players.delete(pid);
      broadcast(curRoom, { t: 'leave', id: pid });
      if (room.players.size === 0) rooms.delete(curRoom);
      else broadcast(curRoom, calcMatchState(room));
    }
    curRoom = null;
  }

  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(buf.toString()); } catch { return; }

    // Lightweight latency ping/pong
    if (m.t === 'ping') {
      send(ws, { t: 'pong', c: m.c, s: Date.now() });
      return;
    }

    if (m.t === 'create' || m.t === 'join' || m.t === 'rejoin') {
      leaveRoom();
      curName = String(m.name || curName).slice(0, 16).replace(/[<>]/g, '');
      curAgent = cleanAgent(m.agent || curAgent);
      let code = m.t === 'create'
        ? makeCode()
        : String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (!code) code = makeCode();
      const roomPass = String(m.pass || '').trim().slice(0, 16);

      if (m.t === 'join' && !rooms.has(code)) {
        send(ws, { t: 'err', msg: `ไม่พบห้องหมายเลข ${code}` });
        return;
      }
      if (!rooms.has(code)) {
        const tgt = Math.max(4, Math.min(8, Math.round(+m.target || 8)));
        rooms.set(code, {
          targetScore: tgt,
          mapId: cleanMap(m.mapId),
          pass: roomPass,
          over: false,
          players: new Map(),
        });
      }
      const room = rooms.get(code);
      if (m.t === 'join' && room.pass && room.pass !== roomPass) {
        send(ws, { t: 'err', msg: 'รหัสผ่านห้องไม่ถูกต้อง' });
        return;
      }
      if (room.players.size >= MAX_ROOM_PLAYERS) {
        send(ws, { t: 'err', msg: 'ห้องเต็มแล้ว (สูงสุด 8 คน)' });
        return;
      }
      curRoom = code;
      let s0 = 0, s1 = 0;
      for (const p of room.players.values()) { if (p.side === 1) s1++; else s0++; }
      const assignedSide = s0 <= s1 ? 0 : 1;
      const initPos = room.mapId === 'shipdeck'
        ? (assignedSide === 0 ? { x: -34, z: 4, yaw: -Math.PI / 2 } : { x: 34, z: 4, yaw: Math.PI / 2 })
        : (assignedSide === 0 ? { x: 0, z: 26, yaw: 0 } : { x: 0, z: -26, yaw: Math.PI });
      const pInfo = {
        ws, name: curName, agent: curAgent, side: assignedSide,
        x: initPos.x, y: 0, z: initPos.z, yaw: initPos.yaw, pit: 0, hp: 100, cr: 0, sl: 0, wep: 2, score: 0, seq: 0,
      };
      room.players.set(pid, pInfo);

      const peers = [];
      for (const [id, p] of room.players) {
        if (id !== pid) {
          peers.push({
            id, name: p.name, agent: p.agent || 'jett', side: p.side || 0,
            x: p.x, y: p.y, z: p.z, yaw: p.yaw, pit: p.pit,
            hp: p.hp, cr: p.cr, sl: p.sl, wep: p.wep, score: p.score, seq: p.seq || 0,
          });
        }
      }
      const ms = calcMatchState(room);
      send(ws, {
        t: 'joined', room: code, id: pid, side: assignedSide, mapId: room.mapId || 'dockyard',
        peers, targetScore: room.targetScore, match: ms,
      });
      broadcast(code, {
        t: 'join', id: pid, name: curName, agent: curAgent, side: assignedSide,
        x: pInfo.x, y: pInfo.y, z: pInfo.z, yaw: pInfo.yaw,
      }, pid);
      broadcast(code, ms);
      return;
    }

    if (m.t === 'leave') {
      leaveRoom();
      send(ws, { t: 'left' });
      return;
    }

    if (!curRoom || !rooms.has(curRoom)) return;
    const room = rooms.get(curRoom);
    const me = room.players.get(pid);
    if (!me) return;

    if (m.t === 'agent') {
      me.agent = cleanAgent(m.agent);
      curAgent = me.agent;
      broadcast(curRoom, { t: 'agent', id: pid, agent: me.agent }, pid);
      return;
    }

    if (m.t === 'rematch') {
      room.over = false;
      for (const p of room.players.values()) {
        p.score = 0;
        p.hp = 100;
      }
      broadcast(curRoom, { t: 'rematch', mapId: room.mapId || 'dockyard' });
      broadcast(curRoom, calcMatchState(room));
      return;
    }

    if (m.t === 'st') {
      const now = Date.now();
      // Gentle rate guard (max ~35 Hz) to protect relay bandwidth on mobile networks
      if (now - lastStAt < 28) return;
      lastStAt = now;
      const seq = +m.seq || 0;
      if (seq && me.seq && seq < me.seq) return;
      me.seq = seq || (me.seq + 1);
      me.x = +m.x || 0; me.y = +m.y || 0; me.z = +m.z || 0;
      me.yaw = +m.yaw || 0; me.pit = +m.pit || 0;
      me.hp = Math.max(0, Math.min(100, +m.hp || 0));
      me.cr = m.cr ? 1 : 0; me.sl = m.sl ? 1 : 0; me.wep = +m.wep || 0;
      if (m.agent) me.agent = cleanAgent(m.agent);
      broadcast(curRoom, {
        t: 'st', id: pid, seq: me.seq, ts: now,
        x: me.x, y: me.y, z: me.z, yaw: me.yaw, pit: me.pit,
        hp: me.hp, cr: me.cr, sl: me.sl, wep: me.wep,
      }, pid);
    } else if (m.t === 'shoot') {
      broadcast(curRoom, { t: 'shoot', id: pid, tx: +m.tx || 0, ty: +m.ty || 0, tz: +m.tz || 0 }, pid);
    } else if (m.t === 'hit') {
      if (room.over) return;
      const target = room.players.get(String(m.to || ''));
      if (!target || m.to === pid) return;
      const dmg = Math.max(1, Math.min(100, +m.dmg || 25));
      send(target.ws, { t: 'dmg', from: pid, fromName: me.name, dmg, hd: !!m.hd });
    } else if (m.t === 'killed') {
      if (room.over) return;
      let scorerId = String(m.by || '');
      if ((!scorerId || !room.players.has(scorerId)) && room.players.size === 2) {
        for (const id of room.players.keys()) {
          if (id !== pid) { scorerId = id; break; }
        }
      }
      const killer = room.players.get(scorerId);
      if (killer && scorerId !== pid) killer.score = (killer.score || 0) + 1;

      const ms = calcMatchState(room);
      if (ms.winnerId) room.over = true;
      broadcast(curRoom, { t: 'kill', id: pid, name: me.name, by: scorerId, byName: killer ? killer.name : '', hd: !!m.hd });
      broadcast(curRoom, ms);
    } else if (m.t === 'respawn') {
      me.hp = 100;
      broadcast(curRoom, { t: 'respawn', id: pid }, pid);
    }
  });

  ws.on('close', leaveRoom);
  ws.on('error', leaveRoom);
});

server.listen(PORT, () => {
  console.log(`Call of Strike Online Server running on port ${PORT}`);
});
