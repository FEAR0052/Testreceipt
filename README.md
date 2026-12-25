# Книга Рецептов — Telegram Glass

Мобильно-оптимизированное веб-приложение (PWA) для хранения рецептов и ведения общего списка покупок в стиле **Telegram Glass**. Работает полностью в браузере, поддерживает светлую/тёмную темы и офлайн-режим (Service Worker + `localStorage`).

## Структура репозитория

- `index.html` — само приложение (HTML, CSS, JS).
- `manifest.json` — манифест PWA для установки на экран телефона.
- `sw.js` — Service Worker для кэширования и офлайн-работы.
- `_headers` — заголовки безопасности и кэширования для Cloudflare Pages.
- `_redirects` — SPA fallback (`/* /index.html 200`) для Cloudflare Pages.
- `.gitignore` — исключение служебных файлов.

## 1. Загрузка в репозиторий GitHub

### Вариант A: через веб-интерфейс GitHub (без консоли)
1. Войдите в GitHub и нажмите **New repository**.
2. Введите имя репозитория (например, `recipes-app`), выберите **Public** или **Private** и нажмите **Create repository**.
3. Нажмите **uploading an existing file** и перетащите все распакованные файлы из архива (`index.html`, `manifest.json`, `sw.js`, `_headers`, `_redirects`, `.gitignore`, `README.md`).
4. Нажмите **Commit changes**.

### Вариант B: через Git в терминале
```bash
git init
git add .
git commit -m "Initial commit: Recipes Telegram Glass PWA"
git branch -M main
git remote add origin https://github.com/<ваш-логин>/<имя-репозитория>.git
git push -u origin main
```

## 2. Настройка в Cloudflare Pages

1. Откройте панель **Cloudflare** → **Workers & Pages** → **Create** → вкладка **Pages**.
2. Выберите **Connect to Git** и подключите ваш аккаунт GitHub.
3. Выберите созданный репозиторий (`recipes-app`) и нажмите **Begin setup**.
4. Укажите настройки сборки:
   - **Project name:** `recipes-app` (или любое удобное имя).
   - **Production branch:** `main`.
   - **Framework preset:** `None`.
   - **Build command:** оставьте пустым.
   - **Build output directory:** `/` (или оставьте пустым / `.` — в зависимости от формы, корень репозитория).
5. Нажмите **Save and Deploy**.

После завершения деплоя вы получите ссылку вида `https://<project-name>.pages.dev`.

## 3. Установка на телефон (PWA)

- **iPhone (Safari):** откройте ссылку → **Поделиться** → **На экран «Домой»**.
- **Android (Chrome):** откройте ссылку → меню (⋮) → **Установить приложение** (или **Добавить на гл. экран**).

При каждом следующем `git push` в ветку `main` Cloudflare Pages автоматически обновит сайт.
