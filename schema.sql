-- Cloudflare D1 Schema for Recipes (Telegram Glass)
-- Список покупок (shopping) остаётся локально в браузере (localStorage).

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  emoji TEXT NOT NULL DEFAULT '🍽️',
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  time TEXT DEFAULT '30 мин',
  difficulty TEXT DEFAULT 'Средне',
  photo TEXT DEFAULT '',
  ingredients TEXT NOT NULL DEFAULT '[]', -- JSON array
  steps TEXT NOT NULL DEFAULT '[]',       -- JSON array
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_recipes_category ON recipes(category);
CREATE INDEX IF NOT EXISTS idx_recipes_updated ON recipes(updated_at DESC);

-- Начальные системные категории
INSERT OR IGNORE INTO categories (id, name, emoji, is_system) VALUES
  ('breakfast', 'Завтраки', '🥞', 1),
  ('main', 'Основные', '🍝', 1),
  ('salads', 'Салаты', '🥗', 1),
  ('desserts', 'Десерты', '🍰', 1),
  ('drinks', 'Напитки', '🧋', 1);
