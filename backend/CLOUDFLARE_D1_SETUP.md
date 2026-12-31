# Подключение Cloudflare D1 для Диады

Прямого доступа к панели Cloudflare из текущего GitHub-инструмента нет, поэтому базу нужно создать в Cloudflare Dashboard вручную. Этот этап не меняет живой сайт.

## 1. Создать D1

1. Открыть Cloudflare Dashboard → Workers & Pages → D1 SQL Database.
2. Создать базу с именем `diada-db`.
3. Скопировать Database ID из карточки базы.
4. В GitHub открыть ветку `feature/backend-foundation`, файл `backend/wrangler.toml`.
5. Заменить `REPLACE_WITH_D1_DATABASE_ID` на скопированный ID и сохранить commit в этой ветке.

Не публиковать ID как секрет: это идентификатор ресурса, но доступ к данным защищается Cloudflare credentials и Worker bindings. Не публиковать API tokens.

## 2. Подготовить локальную сборку

В папке `backend` на компьютере с Node.js:

```bash
npm install
npm run typecheck
npm run dev
```

Wrangler попросит авторизоваться в Cloudflare при работе с remote-ресурсами. Для локального preview можно использовать local D1.

## 3. Применить миграции

Сначала проверить конфигурацию и пустоту базы. Затем:

```bash
npm run d1:remote
```

Миграции расположены в `backend/schema`. Они создают структуру таблиц, но не импортируют пока содержимое статического сайта.

## 4. Перед deployment

- Указать `APP_ORIGIN` как точный origin портала, например без лишних путей.
- Проверить CORS с production-доменом.
- Прогнать typecheck и endpoint tests.
- Убедиться, что auth/admin endpoints закрыты от неавторизованных операций.
- Не деплоить до review текущего Worker и проверки password/session flows.

## Что должно появиться после подключения

Пока D1 пустая, публичный lore API вернёт пустой список. Старый статический сайт продолжит работать независимо. Следующий этап после подключения базы — тесты регистрации/входа и email recovery, затем перенос существующих статей и подключение фронтенда к API.
