# Книга Рецептов — Telegram Glass (Cloudflare D1 + Worker)

Мобильно-оптимизированное веб-приложение (PWA) в стиле **Telegram Glass**.

- **Рецепты и категории** синхронизируются для всех пользователей через **Cloudflare D1** (общая база SQLite в Cloudflare).
- **Список покупок** остаётся **локальным** на каждом устройстве (`localStorage`).

## Структура проекта

- `index.html` — фронтенд приложения (Telegram Glass, PWA).
- `src/worker.js` — Cloudflare Worker с API (`/api/recipes`, `/api/categories`) и отдачей статики через `env.ASSETS`.
- `schema.sql` — SQL-схема таблиц `categories` и `recipes` для Cloudflare D1.
- `wrangler.jsonc` — конфиг Cloudflare Workers + Assets + D1 binding.
- `manifest.json` — манифест PWA.
- `sw.js` — Service Worker для кэширования и офлайн-работы.
- `_headers` — заголовки безопасности и кэширования.
- `.assetsignore` — исключает служебные файлы из публичной раздачи.

## Настройка Cloudflare D1 (один раз)

1. Зайдите в панель **Cloudflare** → **Storage & Databases** → **D1 SQL Database** → **Create**.
2. Назовите базу `recipes-db` и нажмите **Create**.
3. Скопируйте **Database ID** и вставьте его в файл `wrangler.jsonc` вместо `ЗАМЕНИТЕ_НА_ВАШ_DATABASE_ID`.
4. Откройте созданную базу → вкладка **Console** → вставьте содержимое файла `schema.sql` и нажмите **Execute**.
5. Загрузите обновлённые файлы в ваш репозиторий GitHub (сделайте `git push` или загрузите через веб-интерфейс).
6. Cloudflare автоматически пересоберёт и задеплоит проект командой `npx wrangler deploy`.

После деплоя любые добавленные, изменённые или удалённые рецепты и категории будут видны **на всех устройствах** по вашей ссылке. Список покупок у каждого пользователя останется своим.
