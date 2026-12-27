/**
 * Cloudflare Worker backend for Recipes PWA (iOS 26 Botanical Glass)
 * Auth: email + password (PBKDF2-SHA256 via Web Crypto) + D1 sessions (HttpOnly cookie)
 * Web Push + Durable Objects (TimerScheduler) for background recipe timers.
 */

const SESSION_COOKIE = 'rb_session';
const SESSION_TTL_SEC = 60 * 60 * 24 * 30; // 30 days

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Credentials': 'true'
  };
}

function json(data, status = 200, extraHeaders = {}, request = null) {
  const cors = request ? getCorsHeaders(request) : {};
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...cors,
      ...extraHeaders
    }
  });
}

function safeParseArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return toHex(hash);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iterations = 100000;
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${iterations}$${toHex(salt)}$${toHex(bits)}`;
}

async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = parseInt(parts[1], 10);
  const salt = fromHex(parts[2]);
  const expectedHex = parts[3];
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  const actualHex = toHex(bits);
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function buildSessionCookie(token, maxAgeSec, request) {
  const isHttps = new URL(request.url).protocol === 'https:';
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

async function createSession(env, userId, request) {
  const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(rawToken);
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`
  ).bind(tokenHash, userId, expiresAt).run();
  return buildSessionCookie(rawToken, SESSION_TTL_SEC, request);
}

async function getSessionUser(request, env) {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;
  const tokenHash = await sha256Hex(rawToken);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  ).bind(tokenHash).first();
  if (!row || row.expires_at <= now) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
    return null;
  }
  return { id: row.id, email: row.email, display_name: row.display_name || '', tokenHash };
}

async function seedDefaultCategoriesForUser(env, userId) {
  const now = Math.floor(Date.now() / 1000);
  const defaults = [
    ['soups', 'Супы', '🍲', 1],
    ['main', 'Второе', '🍽️', 1],
    ['salads', 'Салаты', '🥗', 1],
    ['breakfast', 'Завтраки', '🥞', 1]
  ];
  const stmts = defaults.map(([id, name, emoji, isSystem]) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO categories (user_id, id, name, emoji, is_system, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userId, id, name, emoji, isSystem, now)
  );
  await env.DB.batch(stmts);
}

// --- WEB PUSH (VAPID + aes128gcm via Web Crypto) ---
function b64UrlToBytes(b64url) {
  const b64 = String(b64url).replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...arrays) {
  const total = arrays.reduce((acc, a) => acc + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

async function importVapidPrivateKey(publicKeyB64Url, privateKeyB64Url) {
  const pub = b64UrlToBytes(publicKeyB64Url);
  const x = bytesToB64Url(pub.slice(1, 33));
  const y = bytesToB64Url(pub.slice(33, 65));
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d: privateKeyB64Url, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

async function createVapidAuthHeader(endpoint, env) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const header = bytesToB64Url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = bytesToB64Url(new TextEncoder().encode(JSON.stringify({
    aud,
    exp,
    sub: env.VAPID_SUBJECT || 'mailto:admin@example.com'
  })));
  const unsigned = `${header}.${payload}`;
  const key = await importVapidPrivateKey(env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsigned)
  );
  const jwt = `${unsigned}.${bytesToB64Url(new Uint8Array(sig))}`;
  return `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`;
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    len * 8
  );
  return new Uint8Array(bits);
}

async function encryptPushPayload(sub, payloadJson) {
  const plaintext = new TextEncoder().encode(payloadJson);
  const clientPub = b64UrlToBytes(sub.p256dh);
  const clientAuth = b64UrlToBytes(sub.auth);

  const localKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const localPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', localKeyPair.publicKey));
  const clientKey = await crypto.subtle.importKey('raw', clientPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: clientKey }, localKeyPair.privateKey, 256));

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyInfo = concatBytes(new TextEncoder().encode('WebPush: info\0'), clientPub, localPubRaw);
  const ikm = await hkdf(clientAuth, sharedSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, new TextEncoder().encode('Content-Encoding: nonce\0'), 12);

  const padded = concatBytes(plaintext, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const idLen = new Uint8Array([localPubRaw.length]);
  return concatBytes(salt, rs, idLen, localPubRaw, cipher);
}

async function sendWebPushToUser(env, userId, payload) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return;
  const { results } = await env.DB.prepare(
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?`
  ).bind(userId).all();

  for (const sub of results || []) {
    try {
      const encrypted = await encryptPushPayload(sub, JSON.stringify(payload));
      const authHeader = await createVapidAuthHeader(sub.endpoint, env);
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          'Authorization': authHeader,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          'TTL': '300',
          'Urgency': 'high'
        },
        body: encrypted
      });
      if (res.status === 404 || res.status === 410) {
        await env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(sub.id).run();
      }
    } catch (e) {
      console.warn('Web push send error:', e);
    }
  }
}

export class TimerScheduler {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/schedule') {
      const data = await request.json();
      const record = { ...data, status: 'scheduled' };
      await this.ctx.storage.put('timer', record);
      await this.ctx.storage.setAlarm(Number(record.endAt));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (request.method === 'DELETE' && url.pathname === '/cancel') {
      await this.ctx.storage.delete('timer');
      await this.ctx.storage.deleteAlarm();
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  }

  async alarm() {
    const timer = await this.ctx.storage.get('timer');
    if (!timer || timer.status !== 'scheduled') return;
    timer.status = 'sent';
    await this.ctx.storage.put('timer', timer);

    await sendWebPushToUser(this.env, timer.userId, {
      title: timer.title || 'Книга рецептов',
      body: timer.body || 'Таймер завершён!',
      timerId: timer.timerId || null,
      recipeId: timer.recipeId || null
    });
  }
}

async function handleShoppingList(env, user, request) {
  const { results } = await env.DB.prepare(
    `SELECT id, text, source, done, created_at, updated_at
     FROM shopping_items
     WHERE user_id = ?
     ORDER BY created_at DESC`
  ).bind(user.id).all();

  return json({
    items: (results || []).map((r) => ({
      id: r.id,
      text: r.text,
      source: r.source || '',
      done: Boolean(r.done),
      updated_at: r.updated_at
    }))
  }, 200, {}, request);
}

async function handleShoppingUpsert(request, env, user) {
  const b = await request.json().catch(() => ({}));
  const text = String(b.text || '').trim();
  if (!text) return json({ error: 'Пустой текст позиции' }, 400, {}, request);

  const now = Date.now();
  const id = String(b.id || `s_${now}_${crypto.randomUUID().slice(0, 6)}`);
  const source = String(b.source || '').trim();
  const done = b.done ? 1 : 0;

  await env.DB.prepare(
    `INSERT INTO shopping_items (id, user_id, text, source, done, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text,
       source = excluded.source,
       done = excluded.done,
       updated_at = excluded.updated_at
     WHERE shopping_items.user_id = excluded.user_id`
  ).bind(id, user.id, text, source, done, now, now).run();

  return json({ item: { id, text, source, done: Boolean(done), updated_at: now } }, 201, {}, request);
}

async function handleShoppingBulkAdd(request, env, user) {
  const b = await request.json().catch(() => ({}));
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return json({ added: 0 }, 200, {}, request);

  const now = Date.now();
  const stmts = items
    .map((it) => ({
      id: String(it.id || `s_${now}_${crypto.randomUUID().slice(0, 6)}`),
      text: String(it.text || '').trim(),
      source: String(it.source || '').trim(),
      done: it.done ? 1 : 0
    }))
    .filter((it) => it.text)
    .map((it) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO shopping_items (id, user_id, text, source, done, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(it.id, user.id, it.text, it.source, it.done, now, now)
    );

  if (stmts.length) await env.DB.batch(stmts);
  return json({ added: stmts.length }, 201, {}, request);
}

async function handleShoppingDelete(env, user, id, mode, request) {
  if (mode === 'done') {
    await env.DB.prepare('DELETE FROM shopping_items WHERE user_id = ? AND done = 1')
      .bind(user.id).run();
    return json({ ok: true }, 200, {}, request);
  }
  if (mode === 'all') {
    await env.DB.prepare('DELETE FROM shopping_items WHERE user_id = ?')
      .bind(user.id).run();
    return json({ ok: true }, 200, {}, request);
  }
  await env.DB.prepare('DELETE FROM shopping_items WHERE user_id = ? AND id = ?')
    .bind(user.id, id).run();
  return json({ ok: true }, 200, {}, request);
}

const VALID_MEAL_SLOTS = new Set(['breakfast', 'lunch', 'dinner', 'snack']);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function sanitizeMealPlan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};

  for (const [dateKey, day] of Object.entries(raw)) {
    if (!DATE_KEY_RE.test(dateKey) || !day || typeof day !== 'object' || Array.isArray(day)) continue;
    const entry = {};
    for (const slot of VALID_MEAL_SLOTS) {
      const val = day[slot];
      if (typeof val === 'string' && val.trim()) {
        entry[slot] = val.trim().slice(0, 128);
      }
    }
    if (Object.keys(entry).length > 0) {
      clean[dateKey] = entry;
    }
  }
  return clean;
}

function safeParseMealPlan(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return sanitizeMealPlan(value);
  }
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    return sanitizeMealPlan(JSON.parse(value));
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS' && path.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: getCorsHeaders(request) });
    }

    if (path.startsWith('/api/')) {
      if (!env.DB) {
        return json({ error: 'D1 binding "DB" is not configured' }, 500, {}, request);
      }

      try {
        if (path === '/api/push/vapid-public-key' && method === 'GET') {
          return json({ publicKey: env.VAPID_PUBLIC_KEY || '' }, 200, {}, request);
        }

        // --- AUTH ROUTES ---
        if (path === '/api/auth/register' && method === 'POST') {
          const b = await request.json();
          const email = String(b.email || '').trim().toLowerCase();
          const password = String(b.password || '');
          const displayName = String(b.display_name || b.name || '').trim() || email.split('@')[0];

          if (!email || !email.includes('@')) {
            return json({ error: 'Введите корректный email' }, 400, {}, request);
          }
          if (password.length < 6) {
            return json({ error: 'Пароль должен быть не короче 6 символов' }, 400, {}, request);
          }

          const existing = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first();
          if (existing) {
            return json({ error: 'Пользователь с таким email уже зарегистрирован' }, 409, {}, request);
          }

          const userId = 'u_' + crypto.randomUUID().replace(/-/g, '');
          const passwordHash = await hashPassword(password);
          const now = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            `INSERT INTO users (id, email, password_hash, display_name, created_at)
             VALUES (?, ?, ?, ?, ?)`
          ).bind(userId, email, passwordHash, displayName, now).run();

          await seedDefaultCategoriesForUser(env, userId);
          const cookie = await createSession(env, userId, request);

          return json(
            { user: { id: userId, email, display_name: displayName } },
            201,
            { 'Set-Cookie': cookie },
            request
          );
        }

        if (path === '/api/auth/login' && method === 'POST') {
          const b = await request.json();
          const email = String(b.email || '').trim().toLowerCase();
          const password = String(b.password || '');
          if (!email || !password) {
            return json({ error: 'Введите email и пароль' }, 400, {}, request);
          }

          const user = await env.DB.prepare(
            `SELECT id, email, password_hash, display_name FROM users WHERE email = ?`
          ).bind(email).first();
          if (!user) {
            return json({ error: 'Неверный email или пароль' }, 401, {}, request);
          }

          const ok = await verifyPassword(password, user.password_hash);
          if (!ok) {
            return json({ error: 'Неверный email или пароль' }, 401, {}, request);
          }

          const cookie = await createSession(env, user.id, request);
          return json(
            { user: { id: user.id, email: user.email, display_name: user.display_name || '' } },
            200,
            { 'Set-Cookie': cookie },
            request
          );
        }

        if (path === '/api/auth/logout' && method === 'POST') {
          const cookies = parseCookies(request.headers.get('Cookie') || '');
          const rawToken = cookies[SESSION_COOKIE];
          if (rawToken) {
            const tokenHash = await sha256Hex(rawToken);
            await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run();
          }
          const clearCookie = buildSessionCookie('', 0, request);
          return json({ ok: true }, 200, { 'Set-Cookie': clearCookie }, request);
        }

        if (path === '/api/auth/me' && method === 'GET') {
          const user = await getSessionUser(request, env);
          if (!user) {
            return json({ user: null }, 200, {}, request);
          }
          return json({ user: { id: user.id, email: user.email, display_name: user.display_name } }, 200, {}, request);
        }

        // --- PROTECTED ROUTES ---
        const user = await getSessionUser(request, env);
        if (!user) {
          return json({ error: 'Требуется авторизация' }, 401, {}, request);
        }

        // --- PUSH & TIMERS ROUTES ---
        if (path === '/api/push/subscribe' && method === 'POST') {
          const b = await request.json().catch(() => ({}));
          const endpoint = String(b.endpoint || '').trim();
          const p256dh = String(b.keys?.p256dh || '').trim();
          const auth = String(b.keys?.auth || '').trim();
          if (!endpoint || !p256dh || !auth) {
            return json({ error: 'Invalid subscription' }, 400, {}, request);
          }
          const id = 'ps_' + (await sha256Hex(`${user.id}:${endpoint}`)).slice(0, 24);
          await env.DB.prepare(
            `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(endpoint) DO UPDATE SET
               user_id = excluded.user_id,
               p256dh = excluded.p256dh,
               auth = excluded.auth,
               updated_at = excluded.updated_at`
          ).bind(id, user.id, endpoint, p256dh, auth, Date.now()).run();
          return json({ ok: true }, 200, {}, request);
        }

        if (path === '/api/timers/schedule' && method === 'POST') {
          if (!env.TIMER_SCHEDULER) {
            return json({ error: 'Durable Object binding missing' }, 500, {}, request);
          }
          const b = await request.json().catch(() => ({}));
          const timerId = String(b.timerId || '').trim();
          const endAt = Number(b.endAt || 0);
          if (!timerId || !Number.isFinite(endAt) || endAt <= Date.now()) {
            return json({ error: 'Invalid timer payload' }, 400, {}, request);
          }
          const doId = env.TIMER_SCHEDULER.idFromName(`${user.id}:${timerId}`);
          const stub = env.TIMER_SCHEDULER.get(doId);
          await stub.fetch('https://timer/schedule', {
            method: 'POST',
            body: JSON.stringify({
              timerId,
              userId: user.id,
              endAt,
              title: String(b.title || 'Книга рецептов').slice(0, 120),
              body: String(b.body || 'Таймер завершён!').slice(0, 240),
              recipeId: b.recipeId ? String(b.recipeId) : null
            })
          });
          return json({ ok: true }, 200, {}, request);
        }

        if (path.startsWith('/api/timers/') && method === 'DELETE') {
          if (!env.TIMER_SCHEDULER) return json({ ok: true }, 200, {}, request);
          const timerId = decodeURIComponent(path.slice('/api/timers/'.length));
          const doId = env.TIMER_SCHEDULER.idFromName(`${user.id}:${timerId}`);
          const stub = env.TIMER_SCHEDULER.get(doId);
          const cancelRes = await stub.fetch('https://timer/cancel', { method: 'DELETE' });
          if (!cancelRes.ok) {
            return json({ error: 'Failed to cancel timer' }, cancelRes.status, {}, request);
          }
          return json({ ok: true }, 200, {}, request);
        }

        // --- SHOPPING SYNC ROUTES ---
        if (path === '/api/shopping' && method === 'GET') return handleShoppingList(env, user, request);
        if (path === '/api/shopping' && method === 'POST') return handleShoppingUpsert(request, env, user);
        if (path === '/api/shopping/bulk' && method === 'POST') return handleShoppingBulkAdd(request, env, user);
        if (path === '/api/shopping/done' && method === 'DELETE') return handleShoppingDelete(env, user, null, 'done', request);
        if (path === '/api/shopping/all' && method === 'DELETE') return handleShoppingDelete(env, user, null, 'all', request);
        if (path.startsWith('/api/shopping/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/shopping/'.length));
          return handleShoppingDelete(env, user, id, 'one', request);
        }

        // --- MEAL PLAN SYNC ROUTES ---
        if (path === '/api/meal-plan' && method === 'GET') {
          const row = await env.DB.prepare(
            `SELECT meal_plan, updated_at FROM user_meal_plans WHERE user_id = ?`
          ).bind(user.id).first();
          if (!row) return json({ meal_plan: {}, updated_at: 0 }, 200, {}, request);
          return json({
            meal_plan: safeParseMealPlan(row.meal_plan),
            updated_at: Number(row.updated_at) || 0
          }, 200, {}, request);
        }

        if (path === '/api/meal-plan' && method === 'PUT') {
          const b = await request.json().catch(() => ({}));
          const incomingPlan = sanitizeMealPlan(b?.meal_plan ?? b?.mealPlan);
          const clientTs = Number(b?.updated_at ?? b?.updatedAt) || Date.now();
          const existing = await env.DB.prepare(
            `SELECT meal_plan, updated_at FROM user_meal_plans WHERE user_id = ?`
          ).bind(user.id).first();
          if (existing && Number(existing.updated_at) > clientTs) {
            return json({
              meal_plan: safeParseMealPlan(existing.meal_plan),
              updated_at: Number(existing.updated_at) || 0
            }, 200, {}, request);
          }
          const updatedAt = Math.max(clientTs, Date.now());
          await env.DB.prepare(
            `INSERT INTO user_meal_plans (user_id, meal_plan, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
               meal_plan = excluded.meal_plan,
               updated_at = excluded.updated_at`
          ).bind(user.id, JSON.stringify(incomingPlan), updatedAt).run();
          return json({ meal_plan: incomingPlan, updated_at: updatedAt }, 200, {}, request);
        }

        // --- FAVORITES SYNC ROUTES ---
        if (path === '/api/favorites' && method === 'GET') {
          try {
            const row = await env.DB.prepare(
              `SELECT recipe_ids, updated_at FROM user_favorites WHERE user_id = ?`
            ).bind(user.id).first();
            if (!row) return json({ favorites: [], updated_at: 0 }, 200, {}, request);
            const ids = safeParseArray(row.recipe_ids).map(String);
            return json({ favorites: ids, updated_at: Number(row.updated_at) || 0 }, 200, {}, request);
          } catch (e) {
            const msg = String(e && e.message || '');
            if (msg.includes('no such table: user_favorites')) {
              return json({ favorites: [], updated_at: 0, migration_needed: true }, 200, {}, request);
            }
            throw e;
          }
        }

        if (path === '/api/favorites' && method === 'PUT') {
          const b = await request.json().catch(() => ({}));
          const rawIds = Array.isArray(b?.favorites) ? b.favorites : [];
          const incomingIds = Array.from(new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 1000);
          const clientTs = Number(b?.updated_at ?? b?.updatedAt) || Date.now();
          try {
            const existing = await env.DB.prepare(
              `SELECT recipe_ids, updated_at FROM user_favorites WHERE user_id = ?`
            ).bind(user.id).first();
            if (existing && Number(existing.updated_at) > clientTs) {
              return json({
                favorites: safeParseArray(existing.recipe_ids).map(String),
                updated_at: Number(existing.updated_at) || 0
              }, 200, {}, request);
            }
            const updatedAt = Math.max(clientTs, Date.now());
            await env.DB.prepare(
              `INSERT INTO user_favorites (user_id, recipe_ids, updated_at)
               VALUES (?, ?, ?)
               ON CONFLICT(user_id) DO UPDATE SET
                 recipe_ids = excluded.recipe_ids,
                 updated_at = excluded.updated_at`
            ).bind(user.id, JSON.stringify(incomingIds), updatedAt).run();
            return json({ favorites: incomingIds, updated_at: updatedAt }, 200, {}, request);
          } catch (e) {
            const msg = String(e && e.message || '');
            if (msg.includes('no such table: user_favorites')) {
              return json({ favorites: incomingIds, updated_at: clientTs, migration_needed: true }, 200, {}, request);
            }
            throw e;
          }
        }

        // --- CATEGORIES ---
        if (path === '/api/categories' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, name, emoji, is_system FROM categories
             WHERE user_id = ?
             ORDER BY is_system DESC,
               CASE id
                 WHEN 'soups' THEN 1
                 WHEN 'main' THEN 2
                 WHEN 'salads' THEN 3
                 WHEN 'breakfast' THEN 4
                 ELSE 5
               END,
               created_at ASC`
          ).bind(user.id).all();
          return json({
            categories: (results || []).map((row) => ({
              id: row.id, name: row.name, emoji: row.emoji || '🍽️', system: Boolean(row.is_system)
            }))
          }, 200, {}, request);
        }

        if (path === '/api/categories' && method === 'POST') {
          const b = await request.json();
          const name = String(b.name || '').trim();
          if (!name) return json({ error: 'Name is required' }, 400, {}, request);
          const id = String(b.id || ('cat_' + Date.now())).trim();
          const emoji = String(b.emoji || '🍽️').trim();
          const isSystem = b.system ? 1 : 0;
          const now = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            `INSERT OR REPLACE INTO categories (user_id, id, name, emoji, is_system, created_at) VALUES (?, ?, ?, ?, ?, ?)`
          ).bind(user.id, id, name, emoji, isSystem, now).run();
          return json({ id, name, emoji, system: Boolean(isSystem) }, 201, {}, request);
        }

        if (path.startsWith('/api/categories/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/categories/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400, {}, request);
          if (id === 'main') {
            return json({ error: 'Категорию «Второе» удалить нельзя' }, 400, {}, request);
          }
          await env.DB.prepare(`DELETE FROM categories WHERE user_id = ? AND id = ?`).bind(user.id, id).run();
          await env.DB.prepare(`UPDATE recipes SET category = 'main' WHERE user_id = ? AND category = ?`).bind(user.id, id).run();
          return json({ ok: true }, 200, {}, request);
        }

        // --- RECIPES ---
        if (path === '/api/recipes' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, title, category, time, difficulty, photo, ingredients, steps, updated_at FROM recipes WHERE user_id = ? ORDER BY updated_at DESC`
          ).bind(user.id).all();
          return json({
            recipes: (results || []).map((row) => ({
              id: row.id, title: row.title, category: row.category || 'main',
              time: row.time || '30 мин', difficulty: row.difficulty || 'Средне',
              photo: row.photo || '', ingredients: safeParseArray(row.ingredients),
              steps: safeParseArray(row.steps), updated_at: row.updated_at || 0
            }))
          }, 200, {}, request);
        }

        if (path === '/api/recipes' && method === 'POST') {
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!title) return json({ error: 'Title is required' }, 400, {}, request);
          const id = String(b.id || ('r_' + Date.now())).trim();
          const category = String(b.category || '').trim();
          if (!category) return json({ error: 'Категория обязательна (например, «Второе»)' }, 400, {}, request);
          const catExists = await env.DB.prepare(
            `SELECT id FROM categories WHERE user_id = ? AND id = ?`
          ).bind(user.id, category).first();
          if (!catExists) return json({ error: 'Указанная категория не найдена' }, 400, {}, request);
          const time = String(b.time || '30 мин').trim();
          const difficulty = String(b.difficulty || 'Средне').trim();
          const photo = String(b.photo || '');
          const ingredients = Array.isArray(b.ingredients) ? b.ingredients : [];
          const steps = Array.isArray(b.steps) ? b.steps : [];
          const now = Math.floor(Date.now() / 1000);
          await env.DB.prepare(
            `INSERT OR REPLACE INTO recipes (user_id, id, title, category, time, difficulty, photo, ingredients, steps, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(user.id, id, title, category, time, difficulty, photo, JSON.stringify(ingredients), JSON.stringify(steps), now).run();
          return json({ id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now }, 201, {}, request);
        }

        if (path.startsWith('/api/recipes/') && method === 'PUT') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!id || !title) return json({ error: 'ID and title are required' }, 400, {}, request);
          const category = String(b.category || '').trim();
          if (!category) return json({ error: 'Категория обязательна (например, «Второе»)' }, 400, {}, request);
          const catExists = await env.DB.prepare(
            `SELECT id FROM categories WHERE user_id = ? AND id = ?`
          ).bind(user.id, category).first();
          if (!catExists) return json({ error: 'Указанная категория не найдена' }, 400, {}, request);
          const time = String(b.time || '30 мин').trim();
          const difficulty = String(b.difficulty || 'Средне').trim();
          const photo = String(b.photo || '');
          const ingredients = Array.isArray(b.ingredients) ? b.ingredients : [];
          const steps = Array.isArray(b.steps) ? b.steps : [];
          const now = Math.floor(Date.now() / 1000);
          const res = await env.DB.prepare(
            `UPDATE recipes SET title = ?, category = ?, time = ?, difficulty = ?, photo = ?, ingredients = ?, steps = ?, updated_at = ?
             WHERE user_id = ? AND id = ?`
          ).bind(title, category, time, difficulty, photo, JSON.stringify(ingredients), JSON.stringify(steps), now, user.id, id).run();
          return json({ id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now, updated: Boolean(res?.meta?.changes) }, 200, {}, request);
        }

        if (path.startsWith('/api/recipes/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400, {}, request);
          const res = await env.DB.prepare(`DELETE FROM recipes WHERE user_id = ? AND id = ?`).bind(user.id, id).run();
          return json({ ok: true, deleted: Boolean(res?.meta?.changes) }, 200, {}, request);
        }

        return json({ error: 'Not found' }, 404, {}, request);
      } catch (err) {
        return json({ error: String(err && err.message ? err.message : err) }, 500, {}, request);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
