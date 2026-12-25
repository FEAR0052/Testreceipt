// Cloudflare Worker + D1 API for Recipes (Telegram Glass)
// Статические файлы (index.html, manifest.json, sw.js) отдаются через env.ASSETS.
// Список покупок (shopping) хранится локально на каждом устройстве в localStorage.

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function mapRecipeRow(row) {
  let ingredients = [];
  let steps = [];
  try { ingredients = JSON.parse(row.ingredients || '[]'); } catch {}
  try { steps = JSON.parse(row.steps || '[]'); } catch {}
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    time: row.time || '30 мин',
    difficulty: row.difficulty || 'Средне',
    photo: row.photo || '',
    ingredients,
    steps,
    updated_at: row.updated_at
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // --- API routes ---
    if (path.startsWith('/api/')) {
      try {
        if (!env.DB) {
          return json({ error: 'D1 binding "DB" is not configured' }, 500);
        }

        // GET /api/categories
        if (path === '/api/categories' && method === 'GET') {
          const { results } = await env.DB.prepare(
            'SELECT id, name, emoji, is_system FROM categories ORDER BY created_at ASC, id ASC'
          ).all();
          const categories = (results || []).map((c) => ({
            id: c.id,
            name: c.name,
            emoji: c.emoji,
            system: Boolean(c.is_system)
          }));
          return json({ categories });
        }

        // POST /api/categories
        if (path === '/api/categories' && method === 'POST') {
          const body = await request.json();
          const name = String(body.name || '').trim();
          const emoji = String(body.emoji || '🍽️').trim();
          const id = String(body.id || ('cat_' + Date.now())).trim();
          if (!name) return json({ error: 'Category name is required' }, 400);

          await env.DB.prepare(
            'INSERT INTO categories (id, name, emoji, is_system) VALUES (?, ?, ?, 0)'
          ).bind(id, name, emoji).run();

          return json({ id, name, emoji, system: false }, 201);
        }

        // DELETE /api/categories/:id
        if (path.startsWith('/api/categories/') && method === 'DELETE') {
          const catId = decodeURIComponent(path.slice('/api/categories/'.length));
          if (!catId) return json({ error: 'Invalid id' }, 400);
          await env.DB.prepare('UPDATE recipes SET category = ? WHERE category = ?').bind('main', catId).run();
          await env.DB.prepare('DELETE FROM categories WHERE id = ? AND is_system = 0').bind(catId).run();
          return json({ ok: true });
        }

        // GET /api/recipes
        if (path === '/api/recipes' && method === 'GET') {
          const { results } = await env.DB.prepare(
            'SELECT * FROM recipes ORDER BY updated_at DESC, id DESC'
          ).all();
          return json({ recipes: (results || []).map(mapRecipeRow) });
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
            `INSERT INTO recipes (id, title, category, time, difficulty, photo, ingredients, steps, updated_at)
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

          await env.DB.prepare(
            `UPDATE recipes
             SET title = ?, category = ?, time = ?, difficulty = ?, photo = ?, ingredients = ?, steps = ?, updated_at = ?
             WHERE id = ?`
          ).bind(
            title, category, time, difficulty, photo,
            JSON.stringify(ingredients), JSON.stringify(steps), now, id
          ).run();

          return json({
            id, title, category, time, difficulty, photo, ingredients, steps, updated_at: now
          });
        }

        // DELETE /api/recipes/:id
        if (path.startsWith('/api/recipes/') && method === 'DELETE') {
          const id = decodeURIComponent(path.slice('/api/recipes/'.length));
          if (!id) return json({ error: 'Invalid id' }, 400);
          await env.DB.prepare('DELETE FROM recipes WHERE id = ?').bind(id).run();
          return json({ ok: true });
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
