/**
 * Cloudflare Worker backend for Recipes PWA (Telegram Glass)
 * Uses Cloudflare D1 binding `DB` and Static Assets binding `ASSETS`.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // Handle CORS preflight
    if (method === 'OPTIONS' && path.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path.startsWith('/api/')) {
      if (!env.DB) {
        return json({ error: 'D1 binding "DB" is not configured' }, 500);
      }

      try {
        // --- CATEGORIES ---
        // GET /api/categories
        if (path === '/api/categories' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, name, emoji, is_system
             FROM categories
             ORDER BY is_system DESC, created_at ASC`
          ).all();

          const categories = (results || []).map((row) => ({
            id: row.id,
            name: row.name,
            emoji: row.emoji || '🍽️',
            system: Boolean(row.is_system)
          }));

          return json({ categories });
        }

        // POST /api/categories
        if (path === '/api/categories' && method === 'POST') {
          const b = await request.json();
          const name = String(b.name || '').trim();
          if (!name) return json({ error: 'Name is required' }, 400);
          const id = String(b.id || ('cat_' + Date.now())).trim();
          const emoji = String(b.emoji || '🍽️').trim();
          const isSystem = b.system ? 1 : 0;
          const now = Math.floor(Date.now() / 1000);

          await env.DB.prepare(
            `INSERT OR REPLACE INTO categories (id, name, emoji, is_system, created_at)
             VALUES (?, ?, ?, ?, ?)`
          ).bind(id, name, emoji, isSystem, now).run();

          return json({ id, name, emoji, system: Boolean(isSystem) }, 201);
        }

        // DELETE /api/categories/:id
        if (path.startsWith('/api/categories/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/categories/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400);

          await env.DB.prepare('DELETE FROM categories WHERE id = ?').bind(id).run();
          await env.DB.prepare(
            `UPDATE recipes SET category = 'main' WHERE category = ?`
          ).bind(id).run();

          return json({ ok: true });
        }

        // --- RECIPES ---
        // GET /api/recipes
        if (path === '/api/recipes' && method === 'GET') {
          const { results } = await env.DB.prepare(
            `SELECT id, title, category, time, difficulty, photo, ingredients, steps, updated_at
             FROM recipes
             ORDER BY updated_at DESC`
          ).all();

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

          return json({ recipes });
        }

        // POST /api/recipes
        if (path === '/api/recipes' && method === 'POST') {
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!title) return json({ error: 'Title is required' }, 400);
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
             (id, title, category, time, difficulty, photo, ingredients, steps, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            id, title, category, time, difficulty, photo,
            JSON.stringify(ingredients), JSON.stringify(steps), now
          ).run();

          return json({
            id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now
          }, 201);
        }

        // PUT /api/recipes/:id
        if (path.startsWith('/api/recipes/') && method === 'PUT') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          const b = await request.json();
          const title = String(b.title || '').trim();
          if (!id || !title) return json({ error: 'ID and title are required' }, 400);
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
             WHERE id = ?`
          ).bind(
            title, category, time, difficulty, photo,
            JSON.stringify(ingredients), JSON.stringify(steps), now, id
          ).run();

          return json({
            id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now,
            updated: Boolean(res?.meta?.changes)
          });
        }

        // DELETE /api/recipes/:id
        if (path.startsWith('/api/recipes/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400);
          const res = await env.DB.prepare('DELETE FROM recipes WHERE id = ?').bind(id).run();
          return json({ ok: true, deleted: Boolean(res?.meta?.changes) });
        }

        return json({ error: 'Not found' }, 404);
      } catch (err) {
        return json({ error: String(err && err.message ? err.message : err) }, 500);
      }
    }

    // --- Static assets fallback ---
    return env.ASSETS.fetch(request);
  }
};
