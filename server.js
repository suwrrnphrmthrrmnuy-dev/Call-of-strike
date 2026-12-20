const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_ROOM_PLAYERS = 8;
const DATA_FILE = path.join(__dirname, 'accounts.json');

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

// roomCode -> { targetScore, over, players: Map<pid, { ws, name, x, y, z, yaw, pit, hp, cr, sl, wep, score }> }
const rooms = new Map();
let nextId = 1;

function makeCode() {
  let c;
  do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(c));
  return c;
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(code, obj, exceptId = null) {
  const room = rooms.get(code);
  if (!room) return;
  const raw = JSON.stringify(obj);
  for (const [id, p] of room.players) {
    if (id !== exceptId && p.ws.readyState === 1) p.ws.send(raw);
  }
}

// Win-by-2 Deuce calculation:
// Examples with base target 4: 4-2 wins; 3-3 -> deuce (target 5); 4-3 -> target 5; 5-3 wins.
// Examples with base target 8: 8-6 wins; 7-7 -> deuce (target 9); 8-7 -> target 9; 9-7 wins.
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
  res.end(`Valstrike FPS Online Server OK | Rooms: ${rooms.size} | Accounts: ${Object.keys(accounts).length}\n`);
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  const pid = 'p' + (nextId++);
  let curRoom = null;
  let curName = 'Player' + pid.slice(1);

  send(ws, { t: 'welcome', id: pid });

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

    if (m.t === 'create' || m.t === 'join') {
      leaveRoom();
      curName = String(m.name || curName).slice(0, 16).replace(/[<>]/g, '');
      let code = m.t === 'create' ? makeCode() : String(m.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      if (!code) code = makeCode();
      const roomPass = String(m.pass || '').trim().slice(0, 16);
      if (m.t === 'join' && !rooms.has(code)) {
        send(ws, { t: 'err', msg: `ไม่พบห้องหมายเลข ${code}` });
        return;
      }
      if (!rooms.has(code)) {
        const tgt = Math.max(4, Math.min(8, Math.round(+m.target || 8)));
        rooms.set(code, { targetScore: tgt, pass: roomPass, over: false, players: new Map() });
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
      const pInfo = { ws, name: curName, x: 0, y: 0, z: 8, yaw: 0, pit: 0, hp: 100, cr: 0, sl: 0, wep: 0, score: 0 };
      room.players.set(pid, pInfo);

      const peers = [];
      for (const [id, p] of room.players) {
        if (id !== pid) peers.push({ id, name: p.name, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pit: p.pit, hp: p.hp, cr: p.cr, sl: p.sl, wep: p.wep, score: p.score });
      }
      const ms = calcMatchState(room);
      send(ws, { t: 'joined', room: code, id: pid, peers, targetScore: room.targetScore, match: ms });
      broadcast(code, { t: 'join', id: pid, name: curName, x: pInfo.x, y: pInfo.y, z: pInfo.z }, pid);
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

    if (m.t === 'rematch') {
      room.over = false;
      for (const p of room.players.values()) {
        p.score = 0;
        p.hp = 100;
      }
      broadcast(curRoom, { t: 'rematch' });
      broadcast(curRoom, calcMatchState(room));
      return;
    }

    if (m.t === 'st') {
      me.x = +m.x || 0; me.y = +m.y || 0; me.z = +m.z || 0;
      me.yaw = +m.yaw || 0; me.pit = +m.pit || 0;
      me.hp = Math.max(0, Math.min(100, +m.hp || 0));
      me.cr = m.cr ? 1 : 0; me.sl = m.sl ? 1 : 0; me.wep = +m.wep || 0;
      broadcast(curRoom, { t: 'st', id: pid, x: me.x, y: me.y, z: me.z, yaw: me.yaw, pit: me.pit, hp: me.hp, cr: me.cr, sl: me.sl, wep: me.wep }, pid);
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
      // If no specific attacker id (e.g. fell), give point to the other player in a 1v1 room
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
  console.log(`Valstrike FPS Online Server running on port ${PORT}`);
});
