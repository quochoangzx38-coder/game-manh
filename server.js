'use strict';
/* Máy chủ cho "Đại Chiến Công Trường" - không cần thư viện ngoài (Node >= 18) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'chugame';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC_ROOM = 'Thế giới chung';

/* ---------- Dữ liệu lưu ---------- */
let DB = { users: {}, houses: {} };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
let saveT = null;
function save() {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = null;
    fs.writeFile(DATA_FILE, JSON.stringify(DB), () => {});
  }, 1500);
}

/* ---------- Trạng thái trực tuyến ---------- */
const sessions = new Map();   // token -> session
const byUser = new Map();     // userKey -> session
const rooms = new Map();      // tên phòng -> {name,pass,max,owner,members:Set(session)}
const parties = new Map();    // partyId -> Set(userKey)
const invites = new Map();    // userKey -> {type,from,at}
let nextId = 1, nextParty = 1;

rooms.set(PUBLIC_ROOM.toLowerCase(), { name: PUBLIC_ROOM, pass: '', max: 1000, owner: null, members: new Set(), host: null, defs: null });

const ukey = n => String(n || '').trim().toLowerCase();
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const err = (msg, code) => { const e = new Error(msg); e.code = code || 400; return e; };

/* ---------- Gửi sự kiện (long-poll) ---------- */
function push(s, m) {
  if (!s || s.dead) return;
  if (m.t === 'npcs') { for (let i = s.q.length - 1; i >= 0; i--) if (s.q[i].t === 'npcs') s.q.splice(i, 1); }
  if (m.t === 'pos') { const i = s.q.findIndex(x => x.t === 'pos' && x.id === m.id); if (i >= 0) s.q.splice(i, 1); }
  s.q.push(m);
  if (s.q.length > 300) s.q.splice(0, s.q.length - 300);
  if (s.res && !s.timer) s.timer = setTimeout(() => flush(s), 30);
}
function flush(s) {
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  if (!s.res) return;
  const res = s.res; s.res = null;
  const out = s.q; s.q = [];
  clearTimeout(s.hold);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(out));
}
function info(s, text) { push(s, { t: 'info', text }); }
const roomOf = s => s.room && rooms.get(s.room);
function toRoom(s, m, includeSelf) {
  const r = roomOf(s); if (!r) return;
  for (const o of r.members) if (includeSelf || o !== s) push(o, m);
}

/* ---------- Phòng ---------- */
function leaveRoom(s, silent) {
  const r = roomOf(s); if (!r) return;
  r.members.delete(s);
  if (r.host === s) { // chuyển quyền điều khiển NPC cho người kế tiếp
    r.host = [...r.members][0] || null;
    if (!r.host) r.defs = null;
    else for (const o of r.members) push(o, { t: 'host', id: r.host.id });
  }
  if (!silent) for (const o of r.members) push(o, { t: 'left', id: s.id, name: s.name });
  s.room = null; s.pos = null;
  if (r.name !== PUBLIC_ROOM && r.members.size === 0) r.emptyAt = Date.now(); // giữ phòng 30 phút để bạn bè còn vào
}
function dropSession(s) {
  if (s.dead) return;
  leaveRoom(s);
  s.dead = true;
  sessions.delete(s.token);
  if (byUser.get(s.key) === s) byUser.delete(s.key);
  leaveParty(s.key);
  if (s.res) { s.res.writeHead(401, { 'Content-Type': 'application/json' }); s.res.end('[]'); s.res = null; }
}
function partyOf(key) { for (const [id, set] of parties) if (set.has(key)) return id; return 0; }
function leaveParty(key) {
  const id = partyOf(key); if (!id) return;
  const set = parties.get(id); set.delete(key);
  if (set.size < 2) { for (const k of set) { const o = byUser.get(k); if (o) info(o, 'Đội đã giải tán'); } parties.delete(id); }
}
const levelOf = u => 1 + Math.floor((u.playSec || 0) / 300);

/* ---------- API ---------- */
const API = {
  register(b) {
    const name = String(b.name || '').trim();
    if (!/^[\p{L}\p{N}_ .-]{2,16}$/u.test(name)) throw err('Tên 2-16 ký tự (chữ, số, khoảng trắng)');
    if (String(b.pass || '').length < 8) throw err('Mật khẩu ít nhất 8 ký tự');
    const k = ukey(name);
    if (DB.users[k]) throw err('Tên đã có người dùng');
    const salt = crypto.randomBytes(16).toString('hex');
    DB.users[k] = { name, salt, hash: hash(b.pass, salt), admin: false, claim: 0, friends: [], playSec: 0 };
    save();
    return login(k, b);
  },
  login(b) {
    const k = ukey(b.name), u = DB.users[k];
    if (!u || !safeEq(hash(String(b.pass || ''), u.salt), u.hash)) throw err('Sai tên hoặc mật khẩu', 401);
    return login(k, b);
  },
  logout(b, s) { dropSession(s); return {}; },
  leave(b, s) { leaveRoom(s); return {}; },
  avatar(b, s) { s.avatar = String(b.avatar || '👤').slice(0, 4); return {}; },
  claim(b, s) { const u = DB.users[s.key], m = u.claim || 0; u.claim = 0; save(); return { money: m }; },
  houses(b, s) {
    const owners = {}; let mine = 0;
    for (const n in DB.houses) { const o = DB.houses[n]; owners[n] = DB.users[o] ? DB.users[o].name : '?'; if (o === s.key) mine = +n; }
    return { owners, mine };
  },
  buyhouse(b, s) {
    const n = +b.n;
    if (!Number.isInteger(n) || n < 1 || n > 20) throw err('Nhà không hợp lệ');
    if (DB.houses[n]) throw err('Nhà đã có chủ');
    for (const x in DB.houses) if (DB.houses[x] === s.key) throw err('Bạn đã có nhà');
    DB.houses[n] = s.key; save(); return { ok: true };
  },
  join(b, s) {
    const nm = String(b.room || '').trim().slice(0, 20) || PUBLIC_ROOM, rk = ukey(nm);
    leaveRoom(s);
    let r = rooms.get(rk);
    if (b.create && !(r && r.owner === s.key)) {
      if (rk === ukey(PUBLIC_ROOM)) throw err('Hãy đặt tên phòng riêng');
      if (r) throw err('Tên phòng đã tồn tại, hãy chọn tên khác hoặc bấm "Vào phòng"');
      const max = Math.max(2, Math.min(30, Math.floor(+b.max) || 10));
      r = { name: nm, pass: String(b.pass || ''), max, owner: s.key, members: new Set(), emptyAt: 0, host: null, defs: null };
      rooms.set(rk, r);
    } else {
      if (!r) throw err('Không có phòng "' + nm + '" (có thể chủ phòng chưa tạo hoặc máy chủ vừa khởi động lại). Bấm "Danh sách phòng" để xem phòng đang mở');
      if (r.pass && r.owner !== s.key && !safeEq(r.pass, String(b.pass || ''))) throw err('Sai mật khẩu phòng');
      if (r.members.size >= r.max) throw err('Phòng đã đầy');
    }
    r.emptyAt = 0;
    s.look = b.look && typeof b.look === 'object' ? b.look : {};
    s.room = rk; s.pos = null; r.members.add(s); if (!r.host) r.host = s;
    const players = [];
    for (const o of r.members) if (o !== s) players.push({ id: o.id, name: o.name, look: o.look, p: o.pos });
    toRoom(s, { t: 'joined', id: s.id, name: s.name, look: s.look, p: null });
    return { room: r.name, players, area: Math.max(0, Math.floor(+b.area) || 0), host: r.host.id, you: s.id, defs: r.defs || [] };
  },
  npcs(b, s) {
    const r = roomOf(s);
    if (!r || r.host !== s || !Array.isArray(b.list) || b.list.length > 200) return {};
    toRoom(s, { t: 'npcs', list: b.list }); return {};
  },
  npcdef(b, s) {
    const r = roomOf(s);
    if (!r || r.host !== s || !Array.isArray(b.defs) || b.defs.length > 200) return {};
    r.defs = b.defs; toRoom(s, { t: 'npcdef', defs: b.defs }); return {};
  },
  npchit(b, s) {
    const r = roomOf(s); if (!r || !r.host || r.host === s) return {};
    const n = (v, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(+v) ? +v : 0));
    push(r.host, { t: 'npchit', from: s.id, id: n(b.id, 0, 1e9), dmg: n(b.dmg, 0, 200), kb: n(b.kb, 0, 20), stun: n(b.stun, 0, 2), down: b.down ? 1 : 0 });
    return {};
  },
  phit(b, s) {
    const r = roomOf(s); if (!r || r.host !== s) return {};
    let t = null; for (const o of r.members) if (o.id === +b.to) t = o;
    if (!t || t === s) return {};
    const n = (v, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(+v) ? +v : 0));
    push(t, { t: 'phit', dmg: n(b.dmg, 0, 60), kb: n(b.kb, 0, 20), stun: n(b.stun, 0, 2), down: b.down ? 1 : 0, x: n(b.x, -2000, 2000), z: n(b.z, -2000, 2000) });
    return {};
  },
  rooms() {
    const list = [];
    for (const r of rooms.values()) if (r.name !== PUBLIC_ROOM) list.push({ name: r.name, count: r.members.size, max: r.max, locked: !!r.pass });
    return { rooms: list };
  },
  pos(b, s) {
    const r = roomOf(s); if (!r) return {};
    const now = Date.now(); if (now - (s.lastPos || 0) < 40) return {};
    s.lastPos = now;
    const f = v => (Number.isFinite(+v) ? Math.max(-2000, Math.min(2000, +v)) : 0);
    const p = { x: f(b.x), y: f(b.y), z: f(b.z), f: Number.isFinite(+b.f) ? +b.f : 0 };
    if (['p1', 'p2', 'p3', 'kick'].includes(b.a)) p.a = b.a;
    if (b.h) p.h = 1;
    s.pos = p;
    toRoom(s, { t: 'pos', id: s.id, p });
    return {};
  },
  who(b, s) {
    const r = roomOf(s), pid = partyOf(s.key), players = [];
    if (r) for (const o of r.members) players.push({ id: o.id, name: o.name, avatar: o.avatar, level: levelOf(DB.users[o.key]), mate: o !== s && !!pid && partyOf(o.key) === pid, me: o === s });
    const u = DB.users[s.key];
    return { players, friends: u.friends.map(k => ({ name: DB.users[k] ? DB.users[k].name : k, online: byUser.has(k) })), owner: !!(r && (r.owner === s.key || u.admin) && r.name !== PUBLIC_ROOM) };
  },
  chat(b, s) {
    let text = String(b.text || '').trim().slice(0, 160);
    if (!text) return {};
    const r = roomOf(s), u = DB.users[s.key];
    const msg = (from, txt, priv) => ({ t: 'chat', at: Date.now(), from, text: txt, private: !!priv });
    if (text[0] === '/') return command(text, s, r, u, msg);
    if (!r) throw err('Hãy vào phòng trước');
    toRoom(s, msg(s.name, text), true);
    return {};
  },
};

function findInRoom(s, name) {
  const r = roomOf(s), k = ukey(name);
  if (r) for (const o of r.members) if (o.key === k) return o;
  return null;
}
function command(text, s, r, u, msg) {
  const [cmd, ...rest] = text.split(/\s+/), arg = rest.join(' ').trim();
  switch (cmd) {
    case '/w': {
      const i = arg.indexOf(':'); if (i < 1) throw err('Dùng: /w tên: nội dung');
      const t = byUser.get(ukey(arg.slice(0, i))), body = arg.slice(i + 1).trim();
      if (!t) throw err('Người này không online');
      push(t, msg(s.name, body, true)); push(s, msg('→ ' + t.name, body, true)); break;
    }
    case '/d': {
      const id = partyOf(s.key); if (!id) throw err('Bạn chưa có đội');
      for (const k of parties.get(id)) push(byUser.get(k), msg('[đội] ' + s.name, arg)); break;
    }
    case '/ban': case '/moi': {
      const t = findInRoom(s, arg); if (!t || t === s) throw err('Không thấy người này trong phòng');
      invites.set(t.key, { type: cmd === '/ban' ? 'friend' : 'party', from: s.key, at: Date.now() });
      info(t, s.name + (cmd === '/ban' ? ' muốn kết bạn' : ' mời bạn vào đội') + ' · bấm "Nhận lời mời" hoặc gõ /ok');
      info(s, 'Đã gửi lời mời tới ' + t.name); break;
    }
    case '/ok': {
      const iv = invites.get(s.key);
      if (!iv || Date.now() - iv.at > 60000) throw err('Không có lời mời nào');
      invites.delete(s.key);
      const from = byUser.get(iv.from), fu = DB.users[iv.from];
      if (iv.type === 'friend') {
        if (!u.friends.includes(iv.from)) u.friends.push(iv.from);
        if (fu && !fu.friends.includes(s.key)) fu.friends.push(s.key);
        save(); info(s, 'Đã kết bạn với ' + (fu ? fu.name : '')); if (from) info(from, s.name + ' đã nhận lời kết bạn');
      } else {
        if (!from) throw err('Người mời đã thoát');
        leaveParty(s.key);
        let id = partyOf(iv.from);
        if (!id) { id = nextParty++; parties.set(id, new Set([iv.from])); }
        parties.get(id).add(s.key);
        for (const k of parties.get(id)) info(byUser.get(k), s.name + ' đã vào đội');
      }
      break;
    }
    case '/roidoi': leaveParty(s.key); info(s, 'Bạn đã rời đội'); break;
    case '/dong': {
      if (!r || r.name === PUBLIC_ROOM || (r.owner !== s.key && !u.admin)) throw err('Bạn không thể đóng phòng này');
      for (const o of [...r.members]) { push(o, { t: 'kicked' }); leaveRoom(o, true); }
      rooms.delete(ukey(r.name));
      break;
    }
    case '/cap': {
      if (!u.admin) throw err('Chỉ Admin');
      const [n, amt] = [rest.slice(0, -1).join(' '), Math.floor(+rest[rest.length - 1])];
      const tu = DB.users[ukey(n)]; if (!tu || !(amt > 0)) throw err('Dùng: /cap tên số_xu');
      tu.claim = (tu.claim || 0) + amt; save();
      const t = byUser.get(ukey(n)); if (t) push(t, { t: 'money', money: amt });
      info(s, 'Đã cấp ' + amt + ' xu cho ' + tu.name); break;
    }
    case '/kick': {
      if (!u.admin && !(r && r.owner === s.key)) throw err('Bạn không có quyền');
      const t = findInRoom(s, arg); if (!t || t === s) throw err('Không thấy người này');
      push(t, { t: 'kicked' }); leaveRoom(t); break;
    }
    default: throw err('Lệnh không có: ' + cmd);
  }
  return {};
}

function login(k, b) {
  const u = DB.users[k], key = String(b.adminKey || '');
  if (key) { if (!safeEq(key, ADMIN_KEY)) throw err('Sai mã Admin'); u.admin = true; save(); }
  const old = byUser.get(k); if (old) { push(old, { t: 'info', text: 'Đăng nhập từ nơi khác' }); dropSession(old); }
  const token = crypto.randomBytes(24).toString('hex');
  const s = { token, key: k, name: u.name, id: nextId++, q: [], res: null, room: null, look: {}, pos: null, avatar: '👤', last: Date.now(), dead: false };
  sessions.set(token, s); byUser.set(k, s);
  return { token, name: u.name, admin: !!u.admin, money: u.claim || 0 };
}

/* ---------- HTTP ---------- */
const INDEX = path.join(__dirname, 'index.html');
function readBody(req) {
  return new Promise((res, rej) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > 150000) { rej(err('Dữ liệu quá lớn', 413)); req.destroy(); } else ch.push(c); });
    req.on('end', () => { try { res(JSON.parse(Buffer.concat(ch).toString() || '{}')); } catch (e) { rej(err('JSON lỗi')); } });
    req.on('error', rej);
  });
}
const sendJSON = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };

const rate = new Map(); // ip -> {n,t}  (chống dò mật khẩu)
function limited(ip, name) {
  if (name !== 'login' && name !== 'register') return false;
  const now = Date.now(), r = rate.get(ip) || { n: 0, t: now };
  if (now - r.t > 60000) { r.n = 0; r.t = now; }
  r.n++; rate.set(ip, r);
  return (name === 'login' || name === 'register') && r.n > 20;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(INDEX).pipe(res);
    }
    if (url.pathname === '/healthz') return sendJSON(res, 200, { ok: true, online: sessions.size });
    if (req.method === 'GET' && url.pathname === '/events') {
      const s = sessions.get(url.searchParams.get('token') || '');
      if (!s) return sendJSON(res, 401, { error: 'Chưa đăng nhập' });
      s.last = Date.now();
      if (s.res) flush(s);
      s.res = res;
      s.hold = setTimeout(() => flush(s), 25000);
      req.on('close', () => { if (s.res === res) { s.res = null; clearTimeout(s.hold); } });
      if (s.q.length) flush(s);
      return;
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      const name = url.pathname.slice(5), fn = API[name];
      if (!fn) return sendJSON(res, 404, { error: 'Không có API này' });
      const ip = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress;
      if (limited(ip, name)) return sendJSON(res, 429, { error: 'Thử quá nhiều, đợi một phút' });
      const body = await readBody(req);
      let s = null;
      if (name !== 'login' && name !== 'register') {
        s = sessions.get(String(body.token || ''));
        if (!s) return sendJSON(res, 401, { error: 'Chưa đăng nhập hoặc hết phiên' });
        s.last = Date.now();
      }
      return sendJSON(res, 200, fn(body, s));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (!res.headersSent) sendJSON(res, e.code || 500, { error: e.code ? e.message : 'Lỗi máy chủ' });
    if (!e.code) console.error(e);
  }
});

/* dọn phiên bỏ rơi + tính thời gian chơi để lên cấp */
setInterval(() => {
  const now = Date.now();
  for (const s of [...sessions.values()]) {
    if (now - s.last > 90000) { dropSession(s); continue; }
    if (s.room) { DB.users[s.key].playSec = (DB.users[s.key].playSec || 0) + 10; }
  }
  for (const [k, r] of rooms) if (r.emptyAt && now - r.emptyAt > 30 * 60000) rooms.delete(k);
  for (const [k, iv] of invites) if (now - iv.at > 60000) invites.delete(k);
  save();
}, 10000).unref();

process.on('SIGTERM', () => { try { fs.writeFileSync(DATA_FILE, JSON.stringify(DB)); } catch (e) {} process.exit(0); });
server.listen(PORT, () => console.log('Đại Chiến Công Trường chạy tại http://localhost:' + PORT));
