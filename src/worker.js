/**
 * Cloudflare Worker backend for Recipes PWA (iOS 26 Botanical Glass)
 * Auth: email + password (PBKDF2-SHA256 via Web Crypto) + D1 sessions (HttpOnly cookie)
 * Strict isolation: every category and recipe belongs to a specific user_id.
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
    ['breakfast', 'Завтраки', '🥞', 1],
    ['main', 'Основные', '🍝', 1],
    ['salads', 'Салаты', '🥗', 1],
    ['desserts', 'Десерты', '🍰', 1],
    ['drinks', 'Напитки', '🧋', 1]
  ];
  const stmts = defaults.map(([id, name, emoji, isSystem]) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO categories (user_id, id, name, emoji, is_system, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(userId, id, name, emoji, isSystem, now)
  );
  await env.DB.batch(stmts);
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
        // --- AUTH ROUTES ---
        // POST /api/auth/register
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

        // POST /api/auth/login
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

        // POST /api/auth/logout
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

        // GET /api/auth/me
        if (path === '/api/auth/me' && method === 'GET') {
          const user = await getSessionUser(request, env);
          if (!user) {
            return json({ user: null }, 200, {}, request);
          }
          return json({ user: { id: user.id, email: user.email, display_name: user.display_name } }, 200, {}, request);
        }

        // --- PROTECTED ROUTES (require logged-in user) ---
        const user = await getSessionUser(request, env);
        if (!user) {
          return json({ error: 'Требуется авторизация' }, 401, {}, request);
        }

        // --- SHOPPING SYNC ROUTES ---
        if (path === '/api/shopping' && method === 'GET') {
          return handleShoppingList(env, user, request);
        }
        if (path === '/api/shopping' && method === 'POST') {
          return handleShoppingUpsert(request, env, user);
        }
        if (path === '/api/shopping/bulk' && method === 'POST') {
          return handleShoppingBulkAdd(request, env, user);
        }
        if (path === '/api/shopping/done' && method === 'DELETE') {
          return handleShoppingDelete(env, user, null, 'done', request);
        }
        if (path === '/api/shopping/all' && method === 'DELETE') {
          return handleShoppingDelete(env, user, null, 'all', request);
        }
        if (path.startsWith('/api/shopping/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/shopping/'.length));
          return handleShoppingDelete(env, user, id, 'one', request);
        }

        // --- MEAL PLAN SYNC ROUTES ---
        if (path === '/api/meal-plan' && method === 'GET') {
          const row = await env.DB.prepare(
            `SELECT meal_plan, updated_at
             FROM user_meal_plans
             WHERE user_id = ?`
          ).bind(user.id).first();

          if (!row) {
            return json({ meal_plan: {}, updated_at: 0 }, 200, {}, request);
          }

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
            `SELECT meal_plan, updated_at
             FROM user_meal_plans
             WHERE user_id = ?`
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

          return json({
            meal_plan: incomingPlan,
            updated_at: updatedAt
          }, 200, {}, request);
        }

        // GET /api/categories
        if (path === '/api/categories' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, name, emoji, is_system
             FROM categories
             WHERE user_id = ?
             ORDER BY is_system DESC, created_at ASC`
          ).bind(user.id).all();

          const categories = (results || []).map((row) => ({
            id: row.id,
            name: row.name,
            emoji: row.emoji || '🍽️',
            system: Boolean(row.is_system)
          }));

          return json({ categories }, 200, {}, request);
        }

        // POST /api/categories
        if (path === '/api/categories' && method === 'POST') {
          const b = await request.json();
          const name = String(b.name || '').trim();
          if (!name) return json({ error: 'Name is required' }, 400, {}, request);
          const id = String(b.id || ('cat_' + Date.now())).trim();
          const emoji = String(b.emoji || '🍽️').trim();
          const isSystem = b.system ? 1 : 0;
          const now = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            `INSERT OR REPLACE INTO categories (user_id, id, name, emoji, is_system, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).bind(user.id, id, name, emoji, isSystem, now).run();

          return json({ id, name, emoji, system: Boolean(isSystem) }, 201, {}, request);
        }

        // DELETE /api/categories/:id
        if (path.startsWith('/api/categories/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/categories/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400, {}, request);

          await env.DB.prepare(
            `DELETE FROM categories WHERE user_id = ? AND id = ?`
          ).bind(user.id, id).run();
          await env.DB.prepare(
            `UPDATE recipes SET category = 'main' WHERE user_id = ? AND category = ?`
          ).bind(user.id, id).run();

          return json({ ok: true }, 200, {}, request);
        }

        // GET /api/recipes
        if (path === '/api/recipes' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, title, category, time, difficulty, photo, ingredients, steps, updated_at
             FROM recipes
             WHERE user_id = ?
             ORDER BY updated_at DESC`
          ).bind(user.id).all();

          const recipes = (results || []).map((row) => ({
            id: row.id,
            title: row.title,
            category: row.category || 'main',
            time: row.time || '30 мин',
            difficulty: row.difficulty || 'Средне',
            photo: row.photo || '',
            ingredients: safeParseArray(row.ingredients),
            steps: safeParseArray(row.steps),
            updated_at: row.updated_at || 0
          }));

          return json({ recipes }, 200, {}, request);
        }

        // POST /api/recipes
        if (path === '/api/recipes' && method === 'POST') {
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!title) return json({ error: 'Title is required' }, 400, {}, request);
          const id = String(b.id || ('r_' + Date.now())).trim();
          const category = String(b.category || 'main').trim();
          const time = String(b.time || '30 мин').trim();
          const difficulty = String(b.difficulty || 'Средне').trim();
          const photo = String(b.photo || '');
          const ingredients = Array.isArray(b.ingredients) ? b.ingredients : [];
          const steps = Array.isArray(b.steps) ? b.steps : [];
          const now = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            `INSERT OR REPLACE INTO recipes
             (user_id, id, title, category, time, difficulty, photo, ingredients, steps, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            user.id, id, title, category, time, difficulty, photo,
            JSON.stringify(ingredients), JSON.stringify(steps), now
          ).run();

          return json({
            id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now
          }, 201, {}, request);
        }

        // PUT /api/recipes/:id
        if (path.startsWith('/api/recipes/') && method === 'PUT') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!id || !title) return json({ error: 'ID and title are required' }, 400, {}, request);
          const category = String(b.category || 'main').trim();
          const time = String(b.time || '30 мин').trim();
          const difficulty = String(b.difficulty || 'Средне').trim();
          const photo = String(b.photo || '');
          const ingredients = Array.isArray(b.ingredients) ? b.ingredients : [];
          const steps = Array.isArray(b.steps) ? b.steps : [];
          const now = Math.floor(Date.now() / 1000);

          const res = await env.DB.prepare(
            `UPDATE recipes
             SET title = ?, category = ?, time = ?, difficulty = ?, photo = ?, ingredients = ?, steps = ?, updated_at = ?
             WHERE user_id = ? AND id = ?`
          ).bind(
            title, category, time, difficulty, photo,
            JSON.stringify(ingredients), JSON.stringify(steps), now, user.id, id
          ).run();

          return json({
            id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now,
            updated: Boolean(res?.meta?.changes)
          }, 200, {}, request);
        }

        // DELETE /api/recipes/:id
        if (path.startsWith('/api/recipes/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400, {}, request);
          const res = await env.DB.prepare(
            `DELETE FROM recipes WHERE user_id = ? AND id = ?`
          ).bind(user.id, id).run();
          return json({ ok: true, deleted: Boolean(res?.meta?.changes) }, 200, {}, request);
        }

        return json({ error: 'Not found' }, 404, {}, request);
      } catch (err) {
        return json({ error: String(err && err.message ? err.message : err) }, 500, {}, request);
      }
    }

    // --- Static assets fallback ---
    return env.ASSETS.fetch(request);
  }
};
