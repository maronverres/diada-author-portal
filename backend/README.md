# Диада API — начальный backend

Cloudflare Worker + D1 foundation для общего сайта и будущего Android-клиента.

## Статус
- [x] Начальная D1-схема пользователей, ролей, лора и читательских функций.
- [x] Публичный GET API для опубликованного канона.
- [x] Health endpoint.
- [x] Базовая регистрация / вход / проверка профиля / выход (email recovery пока не готов).
- [x] Базовые серверные сессии и чтение назначенных ролей (требуют security review перед production).
- [ ] Авторская CRUD-панель и публикация.
- [ ] Перенос существующего статического контента в D1.
- [ ] Подключение сайта к API.
- [ ] Android-клиент.

## Маршруты
- GET /api/health — проверка сервиса.
- GET /api/lore?type=character&q=... — публичный список.
- GET /api/lore/:id-or-slug — публичная запись.
- /api/auth/* и /api/admin/* пока возвращают 501 и не выполняют операции.

Публичный API показывает только visibility=public, canon_status=canon и deleted_at=NULL.

## Подготовка Cloudflare
См. подробную инструкцию: `CLOUDFLARE_D1_SETUP.md`. В папке также есть `package.json` и `tsconfig.json` для Wrangler/TypeScript.


1. Создать D1 database diada-db.
2. Установить Wrangler в локальном окружении: npm install -D wrangler.
3. Указать реальный D1 ID в wrangler.toml.
4. Установить APP_ORIGIN как точный origin опубликованного сайта.
5. Применить миграцию: npx wrangler d1 migrations apply diada-db --remote.
6. Деплоить только после реализации и проверки авторизации.

## Безопасность
Не хранить мастер-ключи или секреты в клиентском коде. Скрытый мастер-вход будет только дополнительным интерфейсным триггером; все права проверяются сервером. Не добавлять write/admin маршруты без authentication middleware и audit logging.
