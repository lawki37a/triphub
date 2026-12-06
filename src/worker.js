// TripHub server. A Cloudflare Worker: serves the app screen from /public and the data API under /api.
// Bindings (see wrangler.jsonc): DB = D1 database, AI = Workers AI, ASSETS = the files in /public.
// Optional secret ANTHROPIC_API_KEY makes the AI guide use Claude instead of Workers AI.

const COLS = new Set(['trip', 'members', 'flights', 'stays', 'chat', 'polls', 'chores', 'expenses', 'places', 'photos', 'events', 'daynotes']);
const IMG = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ID = /^[\w-]{1,64}$/;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const err = (code, s) => json({ error: code }, s);

async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('triphub:' + s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}

let ready = false;
async function init(db) {
  if (ready) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS items(col TEXT, id TEXT, data TEXT, upd INTEGER, del INTEGER DEFAULT 0, PRIMARY KEY(col, id))'),
    db.prepare('CREATE INDEX IF NOT EXISTS items_upd ON items(upd)'),
    db.prepare('CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY, type TEXT, data BLOB, ts INTEGER)'),
  ]);
  ready = true;
}

async function askAI(env, system, messages) {
  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.CLAUDE_MODEL || 'claude-haiku-5-5', max_tokens: 900, system, messages }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error('ai_failed');
    return (j.content || []).map(c => c.text || '').join('');
  }
  if (env.AI) {
    const r = await env.AI.run(env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [{ role: 'system', content: system }, ...messages], max_tokens: 900 });
    return r.response || '';
  }
  return null;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    return api(request, env, path.slice(5).split('/').filter(Boolean));
  },
};

async function api(request, env, p) {
  const db = env.DB;
  if (!db) return err('no_db', 503);
  try {
    await init(db);
    const m = request.method;
    const stored = await db.prepare("SELECT v FROM meta WHERE k='code'").first('v');

    // Open routes
    if (p[0] === 'state' && m === 'GET') return json({ setup: !!stored });
    if (p[0] === 'setup' && m === 'POST') {
      if (stored) return err('already_setup', 409);
      const { code } = await request.json();
      if (typeof code !== 'string' || code.length < 6 || code.length > 80) return err('bad_code', 400);
      await db.prepare("INSERT INTO meta(k, v) VALUES('code', ?)").bind(await sha(code)).run();
      return json({ ok: true });
    }
    // Photos are served by their unguessable id, because <img> cannot send the trip code.
    if (p[0] === 'photos' && m === 'GET' && ID.test(p[1] || '')) {
      const row = await db.prepare('SELECT type, data FROM blobs WHERE id = ?').bind(p[1]).first();
      if (!row) return err('not_found', 404);
      return new Response(new Uint8Array(row.data), { headers: { 'content-type': IMG.has(row.type) ? row.type : 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    }

    // Everything below needs the trip code
    const given = request.headers.get('x-trip-code') || '';
    if (!stored || !given || (await sha(given)) !== stored) return err('bad_code', 401);

    if (p[0] === 'check') return json({ ok: true });

    if (p[0] === 'sync' && m === 'GET') {
      const since = Number(new URL(request.url).searchParams.get('since')) || 0;
      const { results } = await db.prepare('SELECT col, id, data, upd, del FROM items WHERE upd > ? ORDER BY upd LIMIT 5000').bind(since).all();
      return json({ items: results, now: results.length ? results[results.length - 1].upd : since });
    }

    if (p[0] === 'items' && COLS.has(p[1]) && ID.test(p[2] || '')) {
      const now = Date.now();
      if (m === 'DELETE') {
        await db.prepare("UPDATE items SET del = 1, data = '{}', upd = ? WHERE col = ? AND id = ?").bind(now, p[1], p[2]).run();
        return json({ ok: true });
      }
      if (m === 'POST') {
        const body = await request.text();
        if (body.length > 100000) return err('too_big', 413);
        const { data, merge } = JSON.parse(body);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return err('bad_data', 400);
        await db.prepare(
          `INSERT INTO items(col, id, data, upd, del) VALUES(?1, ?2, ?3, ?4, 0)
           ON CONFLICT(col, id) DO UPDATE SET
             data = CASE WHEN ?5 = 1 AND items.del = 0 THEN json_patch(items.data, excluded.data) ELSE excluded.data END,
             upd = excluded.upd, del = 0`
        ).bind(p[1], p[2], JSON.stringify(data), now, merge ? 1 : 0).run();
        return json({ ok: true });
      }
    }

    if (p[0] === 'photos' && m === 'POST') {
      const type = (request.headers.get('content-type') || '').split(';')[0];
      if (!IMG.has(type)) return err('bad_type', 415);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > 1900000) return err('too_big', 413);
      const id = crypto.randomUUID();
      await db.prepare('INSERT INTO blobs(id, type, data, ts) VALUES(?, ?, ?, ?)').bind(id, type, buf, Date.now()).run();
      return json({ id });
    }
    if (p[0] === 'photos' && m === 'DELETE' && ID.test(p[1] || '')) {
      await db.prepare('DELETE FROM blobs WHERE id = ?').bind(p[1]).run();
      return json({ ok: true });
    }

    if (p[0] === 'ai' && m === 'POST') {
      const { system, messages } = await request.json();
      if (!Array.isArray(messages) || !messages.length || JSON.stringify(messages).length > 40000) return err('bad_data', 400);
      const clean = messages.slice(-20).map(x => ({ role: x.role === 'assistant' ? 'assistant' : 'user', content: String(x.content || '') }));
      const text = await askAI(env, String(system || '').slice(0, 6000), clean);
      if (text === null) return err('no_ai', 501);
      return json({ text });
    }

    return err('not_found', 404);
  } catch (e) {
    return err(e && e.message === 'ai_failed' ? 'ai_failed' : 'server_error', 500);
  }
}
