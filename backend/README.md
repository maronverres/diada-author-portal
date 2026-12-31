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
- [x] Реализован private media storage API через Cloudflare R2: авторская загрузка/список/удаление, безопасная выдача, ограничения PNG/JPEG/WebP и 5 MiB, проверка сигнатуры, аудит и тесты приватного/публичного доступа. В staging Wrangler добавлен R2 binding; реальное staging-хранилище и deployment ещё не настроены.

Код находится в ветке `feature/backend-foundation`; CI #130 на коммите `7a296cd7c8fde9cc5d717257a1e11834706b4aae` прошёл успешно. Worker пока не развёрнут, сайт не подключён к API, PR не слит в main. Наличие API в репозитории не означает, что аккаунты уже доступны посетителям.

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

## Медиа: безопасный план R2 (ещё не реализован)

Таблица `media_assets` уже хранит метаданные и `storage_key`, но объектное хранилище, upload/serve/delete API и UI загрузки отсутствуют. Не считать media upload готовым до реализации и CI.

### Предлагаемая схема
- Cloudflare R2 bucket — **private**, без публичного bucket URL и без клиентских R2 credentials.
- Worker получает R2 binding; загрузка идёт через авторизованный API, только после серверной проверки роли author/master.
- Генерировать storage key на сервере из случайного media ID; никогда не использовать пользовательский filename как путь/ключ.
- Первая версия ограничена растровыми изображениями PNG, JPEG и WebP, до 5 MiB на файл. Запрещать SVG и HTML-подобные форматы; не доверять одному лишь присланному Content-Type, проверять сигнатуру файла.
- При загрузке проверять optional lore entry: запись должна существовать, не быть soft-deleted; создавать metadata row в D1 и audit event. В metadata сохранять исходное имя только как безопасную подпись, нормализованный MIME, размер, uploader и alt/caption.
- Не возвращать storage key или внутренние R2 сведения в публичных листингах. Media ID — внешний непрозрачный идентификатор.
- `GET /api/media/:id`: публичная выдача только если asset связан с опубликованной канонической public lore entry; иначе — author/master сессия. Не attached media по умолчанию приватны. Устанавливать MIME, `X-Content-Type-Options: nosniff`, безопасный Content-Disposition и Cache-Control по уровню доступа; private content не кешировать публичными CDN.
- `DELETE /api/author/media/:id`: author/master-only; сначала проверять ownership/access, удаление из R2 и D1 проводить с учётом отказов, писать audit log. Нужен безопасный cleanup path для orphaned objects.
- Ограничить частоту и суммарный объём upload; проверять размер до чтения всего тела, не буферизовать большие файлы. Учитывать EXIF/геоданные: до публичной публикации нужна очистка метаданных или предупреждение автору.
- Для первой версии использовать Worker proxy upload, а не presigned direct upload: проще держать role checks, MIME/size limits и audit в одном месте. Direct upload рассматривать только после отдельного дизайна лимитов и signed URL expiry.

### Этапы реализации
1. Добавить R2 binding только в отдельную staging Wrangler config и fake R2 в Miniflare tests.
2. Реализовать author upload, media listing/metadata edit, safe read/serve и delete endpoints; добавить тесты reader denial, author permission, MIME/size/key validation, private/public access, missing objects и audit.
3. Подключить UI загрузки к существующей записи и показать alt text/caption; не добавлять автоматическую публикацию.
4. Создать отдельный staging bucket и проверить upload/serve/delete на staging. Production bucket и deploy не создавать без отдельного согласования.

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
