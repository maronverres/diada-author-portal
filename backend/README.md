# Диада API — backend foundation

Cloudflare Worker + D1 для общего сайта-атласа и будущего Android-клиента. Сайт и приложение должны работать через один API и одну базу; клиент не подключается к D1 напрямую.

## Статус

- [x] D1-схема пользователей, ролей, лора, истории версий и читательских функций.
- [x] Публичный GET API для опубликованного канона.
- [x] Регистрация читателя, вход, профиль с ролями и выход.
- [x] Сессии с хешированием токена и базовое ограничение auth-попыток.
- [x] Reader API: прогресс, история последних 30 материалов, избранное и настройки.
- [x] Авторские маршруты: список/чтение приватных черновиков, создание/редактирование, публикация/снятие, версии/восстановление, связи и аудит; доступ проверяется серверной ролью.
- [x] Авторская мастерская UI и browser API adapter; тесты UI/adapter и backend поведения проходят в CI.
- [x] Изолированная staging-конфигурация Wrangler, runbook, проверка конфигурации и read-only smoke workflow подготовлены.
- [ ] Создать отдельную staging D1 и Worker, заменить staging placeholder ID и задать точный HTTPS site origin.
- [ ] Выполнить read-only smoke test на реально развёрнутом staging Worker.
- [ ] Email-подтверждение и восстановление пароля.
- [ ] Полная security review и дополнительные ограничения злоупотреблений.
- [ ] Перенос существующего статического контента в D1 и подключение сайта к API.
- [ ] Android-клиент, использующий общий API.

Код находится в ветке `feature/backend-foundation`; CI #119 на коммите `4614e0eb6e3bbc9770ebba0ba602c0f9927798e7` прошёл успешно. Worker пока не развёрнут, сайт не подключён к API, PR не слит в main. Наличие API в репозитории не означает, что аккаунты уже доступны посетителям.

## Реализованные маршруты

### Общедоступные материалы
- `GET /api/health` — проверка Worker.
- `GET /api/lore?type=character&q=...` — список опубликованного канона.
- `GET /api/lore/:id-or-slug` — отдельная запись.

Публичный API отдаёт только `visibility=public`, `canon_status=canon`, `deleted_at=NULL`.

### Авторизация
- `POST /api/auth/register` — регистрация email + пароль (12–128 символов), необязательное имя; выдаётся только роль reader.
- `POST /api/auth/login` — вход.
- `GET /api/auth/me` — профиль и назначенные роли.
- `POST /api/auth/logout` — отзыв текущей сессии.

Пароль хранится как PBKDF2-HMAC-SHA-256 hash с индивидуальной солью. В D1 хранится только SHA-256 hash случайного bearer-токена; срок сессии — 30 дней. Перед production требуется security review, email recovery и проверка безопасного хранения токена в клиенте.

### Читательский аккаунт (требуется действующая сессия)
- `GET /api/account/reading-progress`
- `PUT /api/account/reading-progress/:entry-id`
- `GET /api/account/history`
- `POST /api/account/history/:entry-id`
- `GET /api/account/favorites`
- `PUT /api/account/favorites/:entry-id`
- `DELETE /api/account/favorites/:entry-id`
- `GET /api/account/preferences`
- `PATCH /api/account/preferences`

Все личные данные привязаны к пользователю из серверной сессии. Непубличные и неканонические записи не доступны этим reader-операциям.

### Авторская мастерская (требуется авторская роль)
- `GET /api/author/lore` — список авторских материалов, включая черновики.
- `GET /api/author/lore/:id` — чтение материала.
- `POST /api/author/lore` — создание черновика.
- `PATCH /api/author/lore/:id` — изменение материала.
- `POST /api/author/lore/:id/publish` — публикация.
- `POST /api/author/lore/:id/unpublish` — снятие с публикации.
- `GET /api/author/lore/:id/versions` — история версий.
- `POST /api/author/lore/:id/restore/:versionId` — восстановление версии.
- `GET /api/author/lore/:id/relations` — чтение связей.
- `POST /api/author/lore/:id/relations` — создание связи.
- `DELETE /api/author/relations/:relation-id` — удаление связи.
- `GET /api/author/audit` — журнал действий.

Права автора проверяются сервером. В браузере мастерская использует API adapter; авторские операции покрыты backend и UI тестами.

## Локальная проверка

Из каталога `backend`:

```sh
npm install
npm run typecheck
npm test
npx wrangler deploy --dry-run --outdir .worker-build
```

Vitest/Miniflare запускают Worker-функции с тестовой D1 и применяют SQL-схему к изолированной тестовой базе. Тесты не используют удалённую production D1.

## Cloudflare и деплой

Перед запуском:
1. Проверить конфигурацию `backend/wrangler.toml` и D1 binding.
2. Установить точный `APP_ORIGIN` в защищённой конфигурации Worker.
3. Провести security review, добавить email-подтверждение и восстановление доступа.
4. Проверить безопасное хранение токенов на web/Android клиентах, CORS allowlist, rate limits и сценарии удаления аккаунта.
5. Применить миграции и выполнить тесты на отдельной staging базе.
6. Получить явное одобрение владельца проекта перед deployment или слиянием в main.

Не хранить мастер-ключи или секреты в клиентском коде. Скрытый мастер-вход только запускает дополнительную проверку; права всегда проверяются сервером.
