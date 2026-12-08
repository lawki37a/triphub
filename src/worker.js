// TripHub server. A Cloudflare Worker: serves the app screen from /public and the data API under /api.
// Bindings (see wrangler.jsonc): DB = D1 database, AI = Workers AI, ASSETS = the files in /public.
// AI guide: secret GEMINI_API_KEY -> Gemini Flash (falls back if it fails); else secret ANTHROPIC_API_KEY -> Claude; else Workers AI.
//
// Locks:
// - Trip code: PBKDF2-SHA256 (10,000 iterations, so a check fits the free plan's ~10 ms CPU), salted. An old SHA-256
//   hash is still accepted once, then replaced with PBKDF2. Wrong codes are counted per IP.
// - After a correct code, the phone gets a signed trip token so later requests skip the slow hash.
// - Each person has a PIN. The server gives their phone a member token. Writes are tied to that person.
// - Photos need a short-lived signed ticket. Only the uploader or the organiser can delete one.
// - The AI guide builds its own instructions. A system prompt from the phone is rejected.

const COLS = new Set(['trip', 'members', 'flights', 'stays', 'chat', 'polls', 'chores', 'expenses', 'places', 'photos', 'events', 'daynotes']);
const IMG = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ID = /^[\w-]{1,64}$/;
const PIN = /^\d{4,6}$/;
const PBKDF2_ITERS = 10000; // Free Workers plan has ~10 ms CPU per request; 100,000 took ~16 ms. Lockouts limit guessing.
const CODE_WINDOW = 15 * 60 * 1000;
const CODE_FAILS = 8;
const PIN_WINDOW = 15 * 60 * 1000;
const PIN_FAILS_IP = 5;
const PIN_FAILS_MEMBER = 8;
const TRIP_TOKEN_MS = 30 * 24 * 60 * 60 * 1000;
const MEMBER_TOKEN_MS = 180 * 24 * 60 * 60 * 1000;
const PHOTO_BUCKET = 2 * 60 * 60 * 1000;
const AI_PER_MEMBER = 12;
const AI_PER_TRIP = 80;
const AI_QUESTION_MAX = 1200;
const AI_HISTORY_MAX = 6;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const err = (code, s = 400, extra) => {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (extra && extra.retry) headers['retry-after'] = String(extra.retry);
  return new Response(JSON.stringify(extra ? { error: code, ...extra } : { error: code }), { status: s, headers });
};

function bufToHex(buf) {
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function hexToBuf(hex) {
  const u = new Uint8Array(hex.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(hex.substr(i * 2, 2), 16);
  return u;
}
function b64urlEncode(bytes) {
  let s = '';
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64urlEncodeStr(str) {
  return b64urlEncode(new TextEncoder().encode(str));
}
function b64urlDecode(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || 'local';
}
function codeMark(stored) {
  return String(stored || '').slice(0, 24);
}
function cleanNick(v) {
  return String(v || '').replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function codeIsStrong(code) {
  if (typeof code !== 'string') return false;
  if (code.length < 12 || code.length > 80) return false;
  if (!/[A-Za-z]/.test(code)) return false;
  if (code.length < 20 && !/[0-9]/.test(code)) return false;
  if (/^(.)\1+$/.test(code)) return false;
  const lower = code.toLowerCase();
  if (/^(password|triphub|qwerty|letmein|welcome|iloveyou|admin|bali)+[0-9]*$/i.test(lower)) return false;
  return true;
}

async function sha256Hex(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return bufToHex(b);
}
async function pbkdf2Hex(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: PBKDF2_ITERS, hash: 'SHA-256' }, key, 256);
  return bufToHex(bits);
}
async function hashSecret(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hex = await pbkdf2Hex(password, salt);
  return `pbkdf2$${PBKDF2_ITERS}$${bufToHex(salt)}$${hex}`;
}
// Old trips stored sha256("triphub:" + code) with no salt. Accept it once, then the caller stores PBKDF2.
async function verifySecret(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  if (/^[0-9a-f]{64}$/.test(stored)) return safeEqual(await sha256Hex(password), stored);
  const m = /^pbkdf2\$(\d+)\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(stored);
  if (!m || Number(m[1]) !== PBKDF2_ITERS) return false;
  const got = await pbkdf2Hex(password, hexToBuf(m[2]));
  return safeEqual(got, m[3]);
}

let secretCache = null;
let hmacCache = null;
async function getSecret(db) {
  if (secretCache) return secretCache;
  let hex = await db.prepare("SELECT v FROM meta WHERE k='secret'").first('v');
  if (!hex || !/^[0-9a-f]{64}$/.test(hex)) {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    await db.prepare("INSERT INTO meta(k,v) VALUES('secret',?) ON CONFLICT(k) DO NOTHING").bind(bufToHex(raw)).run();
    hex = await db.prepare("SELECT v FROM meta WHERE k='secret'").first('v');
  }
  secretCache = hexToBuf(hex);
  hmacCache = null;
  return secretCache;
}
async function hmacKey(db) {
  if (hmacCache) return hmacCache;
  const raw = await getSecret(db);
  hmacCache = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return hmacCache;
}
async function makeToken(db, kind, fields) {
  const body = b64urlEncodeStr(JSON.stringify({ k: kind, ...fields }));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(db), new TextEncoder().encode(kind + '.' + body)));
  return body + '.' + b64urlEncode(sig);
}
async function readToken(db, kind, token) {
  if (!token || typeof token !== 'string' || token.length > 2000) return null;
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const body = token.slice(0, i);
  let sig;
  try { sig = b64urlDecode(token.slice(i + 1)); } catch { return null; }
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(db), sig, new TextEncoder().encode(kind + '.' + body));
  if (!ok) return null;
  let obj;
  try { obj = JSON.parse(new TextDecoder().decode(b64urlDecode(body))); } catch { return null; }
  if (!obj || obj.k !== kind) return null;
  if (typeof obj.e === 'number' && obj.e < Date.now()) return null;
  return obj;
}
function tripToken(db, stored) {
  return makeToken(db, 'trip', { e: Date.now() + TRIP_TOKEN_MS, c: codeMark(stored) });
}
function memberToken(db, id, ver) {
  return makeToken(db, 'member', { e: Date.now() + MEMBER_TOKEN_MS, m: id, v: ver });
}
function photoExp() {
  return Math.floor(Date.now() / PHOTO_BUCKET) * PHOTO_BUCKET + PHOTO_BUCKET;
}
async function photoSig(db, id, exp, mark) {
  const msg = `photo.${mark}.${exp}.${id}`;
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(db), new TextEncoder().encode(msg)));
  return b64urlEncode(sig);
}
async function photoSigOk(db, id, exp, mark, sig) {
  if (!sig || sig.length > 200) return false;
  let bytes;
  try { bytes = b64urlDecode(sig); } catch { return false; }
  const msg = `photo.${mark}.${exp}.${id}`;
  return crypto.subtle.verify('HMAC', await hmacKey(db), bytes, new TextEncoder().encode(msg));
}
async function photoSigMap(db, stored) {
  const exp = photoExp();
  const mark = codeMark(stored);
  const { results } = await db.prepare("SELECT data FROM items WHERE col='photos' AND del=0").all();
  const sigs = {};
  for (const r of results || []) {
    let d;
    try { d = JSON.parse(r.data) || {}; } catch { continue; }
    if (!d.asset || !ID.test(String(d.asset)) || sigs[d.asset]) continue;
    sigs[d.asset] = await photoSig(db, String(d.asset), exp, mark);
  }
  return { photoExp: exp, photoSigs: sigs };
}

async function rateGate(db, key, max, windowMs) {
  const row = await db.prepare('SELECT n, t FROM limits WHERE k=?').bind(key).first();
  if (!row) return { ok: true };
  if (Date.now() - row.t > windowMs) return { ok: true };
  if (row.n >= max) return { ok: false, retry: Math.max(1, Math.ceil((row.t + windowMs - Date.now()) / 1000)) };
  return { ok: true };
}
async function rateFail(db, key, windowMs) {
  const now = Date.now();
  await db.prepare(
    `INSERT INTO limits(k, n, t) VALUES(?1, 1, ?2)
     ON CONFLICT(k) DO UPDATE SET
       n = CASE WHEN (?2 - limits.t) > ?3 THEN 1 ELSE limits.n + 1 END,
       t = CASE WHEN (?2 - limits.t) > ?3 THEN ?2 ELSE limits.t END`
  ).bind(key, now, windowMs).run();
}
async function rateReset(db, key) {
  await db.prepare('DELETE FROM limits WHERE k=?').bind(key).run();
}
async function lockedNow(db, key, max, windowMs) {
  const g = await rateGate(db, key, max, windowMs);
  return g.ok ? null : g.retry;
}

let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS items(col TEXT, id TEXT, data TEXT, upd INTEGER, del INTEGER DEFAULT 0, PRIMARY KEY(col, id))'),
    db.prepare('CREATE INDEX IF NOT EXISTS items_upd ON items(upd)'),
    db.prepare('CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, type TEXT, data BLOB, ts INTEGER, owner TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS limits(k TEXT PRIMARY KEY, n INTEGER NOT NULL, t INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS member_auth(id TEXT PRIMARY KEY, pin TEXT NOT NULL, ver INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS ai_log(member TEXT, ts INTEGER)'),
    db.prepare('CREATE INDEX IF NOT EXISTS ai_log_ts ON ai_log(ts)'),
    db.prepare('CREATE INDEX IF NOT EXISTS ai_log_member ON ai_log(member, ts)'),
  ]);
  // Existing databases were created before blobs.owner existed.
  try { await db.prepare('ALTER TABLE blobs ADD COLUMN owner TEXT').run(); } catch (e) { /* column already there */ }
  await getSecret(db);
  await bootstrapAdmin(db);
  ready = true;
}

async function bootstrapAdmin(db) {
  const { results } = await db.prepare("SELECT id, data, upd FROM items WHERE col='members' AND del=0").all();
  if (!results || !results.length) return;
  let has = false;
  let best = null;
  for (const r of results) {
    let d = {};
    try { d = JSON.parse(r.data) || {}; } catch { d = {}; }
    if (d.role === 'admin') has = true;
    const ts = Number(d.ts) || Number(r.upd) || 0;
    if (!best || ts < best.ts) best = { id: r.id, data: d, ts };
  }
  if (has || !best) return;
  best.data.role = 'admin';
  if (best.data.pinSet !== true) best.data.pinSet = false;
  await db.prepare("UPDATE items SET data=?, upd=? WHERE col='members' AND id=?").bind(JSON.stringify(best.data), Date.now(), best.id).run();
}

async function loadItem(db, col, id) {
  const row = await db.prepare('SELECT data, del FROM items WHERE col=? AND id=?').bind(col, id).first();
  if (!row || row.del) return null;
  try { return JSON.parse(row.data) || {}; } catch { return {}; }
}
async function listData(db, col, limit) {
  const { results } = await db.prepare('SELECT data FROM items WHERE col=? AND del=0 LIMIT ?').bind(col, limit).all();
  const out = [];
  for (const r of results || []) {
    try { out.push(JSON.parse(r.data) || {}); } catch { /* skip a bad row */ }
  }
  return out;
}

async function authTrip(db, request) {
  const stored = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
  if (!stored) return { ok: false, error: 'bad_code', status: 401 };
  const session = await readToken(db, 'trip', request.headers.get('x-trip-token') || '');
  if (session && session.c === codeMark(stored)) {
    const renew = typeof session.e === 'number' && session.e - Date.now() < 7 * 24 * 60 * 60 * 1000;
    return { ok: true, stored, renew };
  }
  const ip = clientIp(request);
  const blocked = await lockedNow(db, 'code:' + ip, CODE_FAILS, CODE_WINDOW);
  if (blocked) return { ok: false, error: 'locked', status: 429, retry: blocked };
  const given = request.headers.get('x-trip-code') || '';
  if (!given || !(await verifySecret('triphub:' + given, stored))) {
    if (given) {
      await rateFail(db, 'code:' + ip, CODE_WINDOW);
      const again = await lockedNow(db, 'code:' + ip, CODE_FAILS, CODE_WINDOW);
      if (again) return { ok: false, error: 'locked', status: 429, retry: again };
    }
    return { ok: false, error: 'bad_code', status: 401 };
  }
  await rateReset(db, 'code:' + ip);
  let current = stored;
  if (/^[0-9a-f]{64}$/.test(stored)) {
    current = await hashSecret('triphub:' + given);
    await db.prepare("UPDATE meta SET v=? WHERE k='code' AND v=?").bind(current, stored).run();
    const now = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
    if (now) current = now;
  }
  return { ok: true, stored: current, renew: true, fresh: true };
}
function denyTrip(auth) {
  if (auth.ok) return null;
  return err(auth.error, auth.status, auth.retry ? { retry: auth.retry } : undefined);
}

async function authMember(db, request) {
  const session = await readToken(db, 'member', request.headers.get('x-member-token') || '');
  if (!session || typeof session.m !== 'string' || !ID.test(session.m)) return null;
  const auth = await db.prepare('SELECT ver FROM member_auth WHERE id=?').bind(session.m).first();
  if (!auth || Number(auth.ver) !== Number(session.v)) return null;
  const row = await loadItem(db, 'members', session.m);
  if (!row) return null;
  return { id: session.m, role: row.role === 'admin' ? 'admin' : 'member', nick: row.nick || '' };
}

async function saveMember(db, id, data) {
  await db.prepare(
    `INSERT INTO items(col, id, data, upd, del) VALUES('members', ?1, ?2, ?3, 0)
     ON CONFLICT(col, id) DO UPDATE SET data=excluded.data, upd=excluded.upd, del=0`
  ).bind(id, JSON.stringify(data), Date.now()).run();
}
async function nickTaken(db, nick, except) {
  const { results } = await db.prepare("SELECT id, data FROM items WHERE col='members' AND del=0").all();
  const want = nick.toLowerCase();
  for (const r of results || []) {
    if (r.id === except) continue;
    try {
      const d = JSON.parse(r.data) || {};
      if (String(d.nick || '').trim().toLowerCase() === want) return true;
    } catch { /* ignore */ }
  }
  return false;
}
async function issueMember(db, id) {
  const row = await db.prepare('SELECT ver FROM member_auth WHERE id=?').bind(id).first();
  if (!row) return null;
  const token = await memberToken(db, id, Number(row.ver));
  const data = await loadItem(db, 'members', id);
  return { id, token, nick: data && data.nick || '', role: data && data.role === 'admin' ? 'admin' : 'member' };
}

function ownMap(obj, memberId, accept) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: true, value: null, present: false };
  if (!Object.prototype.hasOwnProperty.call(obj, memberId)) return { ok: true, value: {}, present: true };
  const v = obj[memberId];
  if (!accept(v)) return { ok: false };
  return { ok: true, value: { [memberId]: v }, present: true };
}

async function handleItem(db, request, member, col, id) {
  if (col === 'members') return err('forbidden', 403);
  const now = Date.now();
  if (request.method === 'DELETE') {
    const existing = await loadItem(db, col, id);
    if ((col === 'chat' || col === 'photos') && existing && existing.by !== member.id && member.role !== 'admin') return err('forbidden', 403);
    if (col === 'photos' && existing && existing.asset && ID.test(String(existing.asset))) {
      const allowed = await canTouchPhoto(db, member, String(existing.asset), existing);
      if (!allowed) return err('forbidden', 403);
      await db.prepare('DELETE FROM blobs WHERE id=?').bind(String(existing.asset)).run();
    }
    await db.prepare("UPDATE items SET del=1, data='{}', upd=? WHERE col=? AND id=?").bind(now, col, id).run();
    return json({ ok: true });
  }
  if (request.method !== 'POST') return null;
  const raw = await request.text();
  if (raw.length > 100000) return err('too_big', 413);
  let body;
  try { body = JSON.parse(raw); } catch { return err('bad_data', 400); }
  let data = body && body.data;
  const merge = body && body.merge ? 1 : 0;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return err('bad_data', 400);
  const existing = await loadItem(db, col, id);

  if (col === 'chat') {
    if (existing) return err('forbidden', 403);
    const text = String(data.text || '').trim();
    if (!text) return err('bad_data', 400);
    data = { text: text.slice(0, 2000), by: member.id, ts: now };
  } else if (col === 'photos') {
    if (existing && existing.by !== member.id && member.role !== 'admin') return err('forbidden', 403);
    const asset = String((existing && existing.asset) || data.asset || '');
    if (!ID.test(asset)) return err('bad_data', 400);
    const blob = await db.prepare('SELECT owner FROM blobs WHERE id=?').bind(asset).first();
    if (!blob) return err('not_found', 404);
    if (blob.owner && blob.owner !== member.id && member.role !== 'admin') return err('forbidden', 403);
    if (!blob.owner && member.role !== 'admin' && !(existing && existing.by === member.id)) return err('forbidden', 403);
    data = { asset, by: existing ? existing.by : member.id, ts: existing && existing.ts ? existing.ts : now };
  } else if (col === 'polls') {
    if ('votes' in data && (data.votes == null || typeof data.votes !== 'object' || Array.isArray(data.votes))) return err('bad_data', 400);
    const vote = ownMap(data.votes, member.id, v => Number.isInteger(v) && v >= 0 && v <= 20);
    if (!vote.ok) return err('bad_data', 400);
    if (merge) {
      if ('votes' in data) data.votes = vote.value || {};
      delete data.by;
    } else {
      const prev = (existing && existing.votes && typeof existing.votes === 'object' && !Array.isArray(existing.votes)) ? existing.votes : {};
      data.votes = { ...prev, ...(vote.value || {}) };
      data.by = (existing && existing.by) || member.id;
      if (!existing) data.ts = now;
    }
  } else if (col === 'places') {
    if ('likes' in data && (data.likes == null || typeof data.likes !== 'object' || Array.isArray(data.likes))) return err('bad_data', 400);
    const like = ownMap(data.likes, member.id, v => typeof v === 'boolean');
    if (!like.ok) return err('bad_data', 400);
    if (merge) {
      if ('likes' in data) data.likes = like.value || {};
      delete data.by;
    } else {
      const prev = (existing && existing.likes && typeof existing.likes === 'object' && !Array.isArray(existing.likes)) ? existing.likes : {};
      data.likes = { ...prev, ...(like.value || {}) };
      data.by = (existing && existing.by) || member.id;
    }
  } else {
    if (merge) delete data.by;
    else data.by = (existing && existing.by) || member.id;
    if (col === 'expenses' && data.paidBy != null && data.paidBy !== '') {
      const who = String(data.paidBy);
      if (!ID.test(who)) return err('bad_data', 400);
      const mem = await db.prepare("SELECT id FROM items WHERE col='members' AND id=? AND del=0").bind(who).first();
      if (!mem) return err('bad_data', 400);
    }
  }

  await db.prepare(
    `INSERT INTO items(col, id, data, upd, del) VALUES(?1, ?2, ?3, ?4, 0)
     ON CONFLICT(col, id) DO UPDATE SET
       data = CASE WHEN ?5 = 1 AND items.del = 0 THEN json_patch(items.data, excluded.data) ELSE excluded.data END,
       upd = excluded.upd, del = 0`
  ).bind(col, id, JSON.stringify(data), now, merge).run();
  return json({ ok: true });
}

async function findPhotoItem(db, assetId) {
  const { results } = await db.prepare("SELECT id, data FROM items WHERE col='photos' AND del=0 AND instr(data, ?) > 0").bind(assetId).all();
  for (const r of results || []) {
    try {
      const d = JSON.parse(r.data) || {};
      if (d.asset === assetId) return { id: r.id, ...d };
    } catch { /* skip */ }
  }
  return null;
}
async function canTouchPhoto(db, member, assetId, item) {
  const blob = await db.prepare('SELECT owner FROM blobs WHERE id=?').bind(assetId).first();
  const owner = (blob && blob.owner) || (item && item.by) || '';
  if (member.role === 'admin') return true;
  return !!owner && owner === member.id;
}

// Live weather for the guide, from Open-Meteo (same source as the Weather screen). Short wait; if it
// fails the guide simply answers without it.
const WX_CODES = {0:'clear',1:'mostly clear',2:'partly cloudy',3:'cloudy',45:'fog',48:'fog',51:'light drizzle',53:'drizzle',55:'heavy drizzle',61:'light rain',63:'rain',65:'heavy rain',80:'rain showers',81:'rain showers',82:'heavy showers',95:'thunderstorm',96:'thunderstorm',99:'thunderstorm'};
// Same rule as the phone (pickPlace in index.html): several places can share a name ("Bali" is also a town in India).
// Use the country typed after the comma, then the best-known one: islands and regions first, then largest population.
const BIG_PLACE = /^(ISL|ISLS|ADM1|ADM2|RGN|PCLI|PCLD)$/;
function pickPlace(rs, dest) {
  rs = rs || [];
  const cc = String(dest || '').split(',').slice(1).map(x => x.trim().toLowerCase()).filter(Boolean);
  let pool = rs;
  if (cc.length) {
    const m = rs.filter(r => cc.some(c => [r.country, r.country_code, r.admin1].some(x => x && String(x).toLowerCase() === c)));
    if (m.length) pool = m;
  }
  const sc = r => (+r.population || 0) + (BIG_PLACE.test(r.feature_code || '') ? 1e6 : 0);
  return [...pool].sort((a, b) => sc(b) - sc(a))[0] || null;
}
async function guideWeather(dest) {
  if (!dest) return '';
  try {
    const t = AbortSignal.timeout(4000);
    const g = await (await fetch('https://geocoding-api.open-meteo.com/v1/search?count=10&language=en&format=json&name=' + encodeURIComponent(String(dest).split(',')[0].trim()), { signal: t })).json();
    const p = pickPlace(g.results, dest);
    if (!p) return '';
    const f = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,weather_code,precipitation&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=5`, { signal: t })).json();
    const c = f.current || {}, d = f.daily || {};
    const days = (d.time || []).map((day, i) => `${day}: ${WX_CODES[d.weather_code[i]] || 'mixed'}, ${Math.round(d.temperature_2m_min[i])}-${Math.round(d.temperature_2m_max[i])} C, rain chance ${d.precipitation_probability_max[i] ?? '?'}%`).join('; ');
    return `Live weather in ${p.name}${p.country ? ', ' + p.country : ''} (Open-Meteo, local time ${c.time || '?'}, time zone ${f.timezone || '?'}): now ${WX_CODES[c.weather_code] || 'mixed'}, ${Math.round(c.temperature_2m)} C, rain ${c.precipitation ?? 0} mm. Next days: ${days}.`;
  } catch (e) { return ''; }
}

async function guideSystem(db) {
  const trip = (await loadItem(db, 'trip', 'main')) || {};
  const stays = await listData(db, 'stays', 30);
  const places = await listData(db, 'places', 40);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM items WHERE col='members' AND del=0").first('n');
  const stayTxt = stays.map(s => `${s.name || 'Stay'}${s.address ? ' (' + s.address + ')' : ''}`).join('; ') || 'none saved';
  const placeTxt = places.map(p => p.name).filter(Boolean).join('; ') || 'none';
  const wx = await guideWeather(trip.dest);
  let local = '';
  try { if (trip.tz) local = ` Local time at the destination: ${new Intl.DateTimeFormat('en-GB', { timeZone: String(trip.tz), weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date())} (${trip.tz}).`; } catch (e) { local = ''; }
  return `You are the travel guide for a group trip. Be brief and practical, plain text only, no markdown. Today is ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.${local} ${wx ? 'Use the live weather below for weather questions. ' : ''}You have no live opening hours or prices: say so when it matters.
Trip: ${trip.name || ''}. Destination: ${trip.dest || 'unknown'}. Dates: ${trip.start || '?'} to ${trip.end || '?'}. Group size: ${n || 'unknown'}.
Stays: ${stayTxt}.
Saved places: ${placeTxt}.
${wx || 'Live weather: not available right now.'}`.slice(0, 6000);
}
const IDEAS_Q = 'Suggest 6 things for this group at the destination that are not in the saved places: a mix of sights, activities and food. Answer with only a JSON array of objects with keys name, kind (one of "todo","sight","food"), address (area or street), note (one sentence why).';

async function aiQuota(db, memberId) {
  const hour = Date.now() - 60 * 60 * 1000;
  await db.prepare('DELETE FROM ai_log WHERE ts < ?').bind(Date.now() - 2 * 60 * 60 * 1000).run();
  const mine = Number(await db.prepare('SELECT COUNT(*) AS n FROM ai_log WHERE member=? AND ts>?').bind(memberId, hour).first('n')) || 0;
  if (mine >= AI_PER_MEMBER) {
    const oldest = Number(await db.prepare('SELECT MIN(ts) AS t FROM ai_log WHERE member=? AND ts>?').bind(memberId, hour).first('t')) || Date.now();
    return Math.max(1, Math.ceil((oldest + 60 * 60 * 1000 - Date.now()) / 1000));
  }
  const all = Number(await db.prepare('SELECT COUNT(*) AS n FROM ai_log WHERE ts>?').bind(hour).first('n')) || 0;
  if (all >= AI_PER_TRIP) {
    const oldest = Number(await db.prepare('SELECT MIN(ts) AS t FROM ai_log WHERE ts>?').bind(hour).first('t')) || Date.now();
    return Math.max(1, Math.ceil((oldest + 60 * 60 * 1000 - Date.now()) / 1000));
  }
  await db.prepare('INSERT INTO ai_log(member, ts) VALUES(?, ?)').bind(memberId, Date.now()).run();
  return 0;
}

// Google Gemini (secret GEMINI_API_KEY, paid tier: the free tier is not allowed for EU users).
// GEMINI_MODEL can pin a model; default is Google's alias for the newest Flash-Lite (fast).
async function askGemini(env, system, messages, modelOverride) {
  const contents = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (!contents.length && role !== 'user') continue;
    contents.push({ role, parts: [{ text: String(m.content || '') }] });
  }
  if (!contents.length) return null;
  const model = modelOverride || env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  // Speed: newer Flash models "think" before answering (default medium). Travel questions
  // don't need that, so ask for low thinking. GEMINI_THINKING can override (low/medium/high).
  // 'low' is used, not 'minimal': the newest Flash models don't accept 'minimal'.
  const call = (thinking) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] }, contents,
      generationConfig: thinking
        ? { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: env.GEMINI_THINKING || 'low' } }
        : { maxOutputTokens: 4096 },
    }),
    // Wait at most GEMINI_WAIT_MS (default 12 s) so a slow Gemini switches to the backup quickly.
    signal: AbortSignal.timeout(Number(env.GEMINI_WAIT_MS) || 12000),
  });
  let r = await call(true);
  // If a (pinned, older) model rejects the thinking setting, try once without it.
  if (r.status === 400) r = await call(false);
  if (!r.ok) {
    // Keep a short piece of Google's reason (never the key) so the owner can see why.
    let why = '';
    try { why = ((await r.json()).error || {}).message || ''; } catch (e) {}
    throw new Error('gemini_' + r.status + (why ? ': ' + String(why).slice(0, 200) : ''));
  }
  const j = await r.json();
  const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  return parts.filter(x => !x.thought).map(x => x.text || '').join('').trim();
}

async function askAI(env, system, messages) {
  try {
    if (env.GEMINI_API_KEY) {
      // Gemini first. If it fails (down, limit, bad key), fall through to Claude or Workers AI.
      try {
        let t;
        try { t = await askGemini(env, system, messages); }
        catch (e1) {
          // Google busy (503) or rate limit (429): try once more right away with the bigger Flash model.
          const busy = e1 && /^gemini_(503|429)/.test(e1.message || '');
          const other = (env.GEMINI_MODEL || 'gemini-flash-lite-latest') === 'gemini-flash-latest' ? 'gemini-flash-lite-latest' : 'gemini-flash-latest';
          if (!busy) throw e1;
          console.error('triphub gemini busy, retrying with', other);
          t = await askGemini(env, system, messages, other);
        }
        if (t) return { text: t, by: 'gemini' };
      } catch (e) {
        const why = e && (e.name === 'TimeoutError' ? 'timeout (no answer within the wait)' : e.message) || 'unknown';
        console.error('triphub gemini failed, using fallback:', why);
        // Save the last reason in the database (meta key ai_last_error) so it can be read without the Worker log.
        try {
          if (env.DB) await env.DB.prepare("INSERT INTO meta(k,v) VALUES('ai_last_error',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
            .bind(JSON.stringify({ at: new Date().toISOString(), model: env.GEMINI_MODEL || 'gemini-flash-lite-latest', why: String(why).slice(0, 300) })).run();
        } catch (e2) {}
      }
    }
    if (env.ANTHROPIC_API_KEY) {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 900, system, messages }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error('ai_failed');
      return { text: (j.content || []).map(c => c.text || '').join(''), by: 'backup' };
    }
    if (env.AI) {
      const r = await env.AI.run(env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'system', content: system }, ...messages], max_tokens: 900 });
      return { text: r.response || '', by: 'backup' };
    }
    return null;
  } catch (e) {
    if (e && e.message === 'ai_failed') throw e;
    console.error('triphub guide unavailable');
    throw new Error('ai_failed');
  }
}

async function withSession(db, stored, payload, renew) {
  const out = { ...payload };
  if (renew) out.token = await tripToken(db, stored);
  return out;
}
function scrubMembers(results) {
  for (const r of results || []) {
    if (r.col !== 'members' || r.del) continue;
    try {
      const d = JSON.parse(r.data) || {};
      delete d.pin;
      delete d.pinHash;
      delete d.token;
      delete d.secret;
      r.data = JSON.stringify(d);
    } catch { /* leave the row as stored */ }
  }
  return results;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    return api(request, env, url);
  },
};

async function api(request, env, url) {
  const db = env.DB;
  if (!db) return err('no_db', 503);
  const p = url.pathname.slice(5).split('/').filter(Boolean);
  try {
    await init(db);
    const m = request.method;

    if (p[0] === 'state' && m === 'GET') {
      const stored = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
      return json({ setup: !!stored });
    }
    if (p[0] === 'setup' && m === 'POST') {
      const ip = clientIp(request);
      const blocked = await lockedNow(db, 'setup:' + ip, 10, 60 * 60 * 1000);
      if (blocked) return err('locked', 429, { retry: blocked });
      const stored = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
      if (stored) return err('already_setup', 409);
      let body;
      try { body = await request.json(); } catch { return err('bad_data', 400); }
      const code = body && typeof body.code === 'string' ? body.code.trim() : '';
      if (!codeIsStrong(code)) {
        await rateFail(db, 'setup:' + ip, 60 * 60 * 1000);
        return err('weak_code', 400);
      }
      const hashed = await hashSecret('triphub:' + code);
      await db.prepare("INSERT INTO meta(k, v) VALUES('code', ?)").bind(hashed).run();
      const saved = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
      await rateReset(db, 'setup:' + ip);
      return json(await withSession(db, saved, { ok: true }, true));
    }

    // <img> cannot send the trip code. Each photo has its own short-lived signature,
    // so a leaked link opens that picture only, and only until it expires.
    if (p[0] === 'photos' && m === 'GET' && ID.test(p[1] || '')) {
      const stored = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');
      const exp = Number(url.searchParams.get('e'));
      const sig = url.searchParams.get('s') || '';
      const fresh = exp && exp >= Date.now() && exp <= Date.now() + PHOTO_BUCKET + 60 * 1000;
      if (!stored || !fresh || !(await photoSigOk(db, p[1], exp, codeMark(stored), sig))) return err('bad_code', 401);
      const row = await db.prepare('SELECT type, data FROM blobs WHERE id = ?').bind(p[1]).first();
      if (!row) return err('not_found', 404);
      const type = IMG.has(row.type) ? row.type : 'application/octet-stream';
      return new Response(new Uint8Array(row.data), {
        headers: {
          'content-type': type,
          'cache-control': 'private, max-age=7200',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    const trip = await authTrip(db, request);
    const denied = denyTrip(trip);
    if (denied) return denied;
    const stored = trip.stored;

    if (p[0] === 'check' && m === 'GET') return json(await withSession(db, stored, { ok: true }, true));

    if (p[0] === 'sync' && m === 'GET') {
      const since = Number(url.searchParams.get('since')) || 0;
      const { results } = await db.prepare('SELECT col, id, data, upd, del FROM items WHERE upd > ? ORDER BY upd LIMIT 5000').bind(since).all();
      scrubMembers(results);
      const now = results.length ? results[results.length - 1].upd : since;
      const payload = { items: results, now };
      if (url.searchParams.get('tickets') === '1') Object.assign(payload, await photoSigMap(db, stored));
      return json(await withSession(db, stored, payload, trip.renew));
    }

    if ((p[0] === 'join' || p[0] === 'claim') && m === 'POST') {
      const ip = clientIp(request);
      let body;
      try { body = await request.json(); } catch { return err('bad_data', 400); }
      const pin = body && typeof body.pin === 'string' ? body.pin.trim() : '';
      if (!PIN.test(pin)) return err('weak_pin', 400);
      if (p[0] === 'join') {
        const joinBlocked = await lockedNow(db, 'join:' + ip, 20, 60 * 60 * 1000);
        if (joinBlocked) return err('locked', 429, { retry: joinBlocked });
        const nick = cleanNick(body.nick);
        if (!nick) return err('bad_data', 400);
        if (await nickTaken(db, nick)) return err('name_taken', 409);
        const id = crypto.randomUUID().replace(/-/g, '').slice(0, 20);
        const { results } = await db.prepare("SELECT data FROM items WHERE col='members' AND del=0").all();
        let role = 'member';
        let hasAdmin = false;
        for (const r of results || []) {
          try { if ((JSON.parse(r.data) || {}).role === 'admin') hasAdmin = true; } catch { /* ignore */ }
        }
        if (!hasAdmin) role = 'admin';
        const ver = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
        const pinHash = await hashSecret('pin:' + pin);
        await db.batch([
          db.prepare('INSERT INTO member_auth(id, pin, ver) VALUES(?, ?, ?)').bind(id, pinHash, ver),
          db.prepare("INSERT INTO items(col, id, data, upd, del) VALUES('members', ?, ?, ?, 0)").bind(id, JSON.stringify({ nick, ts: Date.now(), role, pinSet: true }), Date.now()),
        ]);
        await rateFail(db, 'join:' + ip, 60 * 60 * 1000);
        return json(await issueMember(db, id));
      }
      const id = body && typeof body.id === 'string' ? body.id : '';
      if (!ID.test(id)) return err('bad_data', 400);
      const item = await loadItem(db, 'members', id);
      if (!item) return err('not_found', 404);
      const ipBlocked = await lockedNow(db, 'pinip:' + ip, PIN_FAILS_IP, PIN_WINDOW);
      if (ipBlocked) return err('locked', 429, { retry: ipBlocked });
      const memBlocked = await lockedNow(db, 'pin:' + id, PIN_FAILS_MEMBER, PIN_WINDOW);
      if (memBlocked) return err('locked', 429, { retry: memBlocked });
      const authRow = await db.prepare('SELECT pin, ver FROM member_auth WHERE id=?').bind(id).first();
      if (!authRow) {
        // This name was created before PINs existed. The first PIN typed for it becomes theirs.
        const ver = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
        const pinHash = await hashSecret('pin:' + pin);
        await db.prepare('INSERT INTO member_auth(id, pin, ver) VALUES(?, ?, ?) ON CONFLICT(id) DO NOTHING').bind(id, pinHash, ver).run();
        const won = await db.prepare('SELECT pin FROM member_auth WHERE id=?').bind(id).first('pin');
        if (won !== pinHash) {
          if (!(await verifySecret('pin:' + pin, won))) {
            await rateFail(db, 'pinip:' + ip, PIN_WINDOW);
            await rateFail(db, 'pin:' + id, PIN_WINDOW);
            return err('bad_pin', 401);
          }
        }
        item.pinSet = true;
        if (item.role !== 'admin') item.role = item.role || 'member';
        await saveMember(db, id, item);
        await rateReset(db, 'pinip:' + ip);
        await rateReset(db, 'pin:' + id);
        return json(await issueMember(db, id));
      }
      if (!(await verifySecret('pin:' + pin, authRow.pin))) {
        await rateFail(db, 'pinip:' + ip, PIN_WINDOW);
        await rateFail(db, 'pin:' + id, PIN_WINDOW);
        const again = (await lockedNow(db, 'pinip:' + ip, PIN_FAILS_IP, PIN_WINDOW)) || (await lockedNow(db, 'pin:' + id, PIN_FAILS_MEMBER, PIN_WINDOW));
        if (again) return err('locked', 429, { retry: again });
        return err('bad_pin', 401);
      }
      await rateReset(db, 'pinip:' + ip);
      await rateReset(db, 'pin:' + id);
      if (!item.pinSet) { item.pinSet = true; await saveMember(db, id, item); }
      return json(await issueMember(db, id));
    }

    const member = await authMember(db, request);

    if (p[0] === 'members' && p[1] === 'reset-pin' && m === 'POST') {
      if (!member) return err('need_member', 401);
      if (member.role !== 'admin') return err('forbidden', 403);
      let body;
      try { body = await request.json(); } catch { return err('bad_data', 400); }
      const id = body && typeof body.id === 'string' ? body.id : '';
      if (!ID.test(id) || id === member.id) return err('bad_data', 400);
      const item = await loadItem(db, 'members', id);
      if (!item) return err('not_found', 404);
      await db.prepare('DELETE FROM member_auth WHERE id=?').bind(id).run();
      await rateReset(db, 'pin:' + id);
      item.pinSet = false;
      await saveMember(db, id, item);
      return json({ ok: true });
    }

    if (p[0] === 'items' && COLS.has(p[1]) && ID.test(p[2] || '')) {
      if (!member) return err('need_member', 401);
      const res = await handleItem(db, request, member, p[1], p[2]);
      if (res) return res;
    }

    if (p[0] === 'photos' && m === 'POST') {
      if (!member) return err('need_member', 401);
      const type = (request.headers.get('content-type') || '').split(';')[0];
      if (!IMG.has(type)) return err('bad_type', 415);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 1900000) return err('too_big', 413);
      const id = crypto.randomUUID();
      await db.prepare('INSERT INTO blobs(id, type, data, ts, owner) VALUES(?, ?, ?, ?, ?)').bind(id, type, buf, Date.now(), member.id).run();
      return json({ id });
    }
    if (p[0] === 'photos' && m === 'DELETE' && ID.test(p[1] || '')) {
      if (!member) return err('need_member', 401);
      const item = await findPhotoItem(db, p[1]);
      const blob = await db.prepare('SELECT owner FROM blobs WHERE id=?').bind(p[1]).first();
      if (!blob && !item) return json({ ok: true });
      if (!(await canTouchPhoto(db, member, p[1], item))) return err('forbidden', 403);
      await db.prepare('DELETE FROM blobs WHERE id=?').bind(p[1]).run();
      if (item) await db.prepare("UPDATE items SET del=1, data='{}', upd=? WHERE col='photos' AND id=?").bind(Date.now(), item.id).run();
      return json({ ok: true });
    }

    if (p[0] === 'ai' && m === 'POST') {
      const raw = await request.text();
      if (raw.length > 12000) return err('too_big', 413);
      let body;
      try { body = JSON.parse(raw); } catch { return err('bad_data', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return err('bad_data', 400);
      // The phone used to send its own system prompt. That is rejected, not ignored.
      if ('system' in body || 'messages' in body) return err('bad_prompt', 400);
      if (!member) return err('need_member', 401);
      let question = '';
      let history = [];
      if (body.purpose === 'ideas') question = IDEAS_Q;
      else {
        if (typeof body.question !== 'string') return err('bad_data', 400);
        question = body.question.trim();
        if (!question || question.length > AI_QUESTION_MAX) return err('bad_data', 400);
        if (body.history != null) {
          if (!Array.isArray(body.history) || body.history.length > AI_HISTORY_MAX) return err('bad_data', 400);
          for (const x of body.history) {
            if (!x || (x.role !== 'user' && x.role !== 'assistant') || typeof x.content !== 'string') return err('bad_data', 400);
            if (x.content.length > AI_QUESTION_MAX) return err('bad_data', 400);
            if (x.content.trim()) history.push({ role: x.role, content: x.content });
          }
        }
      }
      const wait = await aiQuota(db, member.id);
      if (wait) return err('slow_down', 429, { retry: wait });
      const ans = await askAI(env, await guideSystem(db), [...history, { role: 'user', content: question }]);
      if (ans === null) return err('no_ai', 501);
      return json(ans);
    }

    return err('not_found', 404);
  } catch (e) {
    if (!(e && e.message === 'ai_failed')) console.error('triphub', e && e.message ? e.message : 'error');
    return err(e && e.message === 'ai_failed' ? 'ai_failed' : 'server_error', 500);
  }
}
