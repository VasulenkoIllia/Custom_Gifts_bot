# Runbook

## 1. Перед запуском
1. Заповнити `.env` або `.env.production` за шаблоном [/.env.production.example](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/.env.production.example).
2. Перевірити наявність:
   - `KEYCRM_TOKEN`
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID`
   - `TELEGRAM_ORDERS_CHAT_ID`
   - `TELEGRAM_OPS_CHAT_ID`
   - `KEYCRM_WEBHOOK_SECRET`
   - `TELEGRAM_REACTION_SECRET_TOKEN`
   - `POSTGRES_PASSWORD` (для docker-compose.prod)
3. Переконатись, що директорії запису доступні:
   - `storage/files/`
   - `storage/temp/`
4. Переконатись, що PostgreSQL доступний за `DATABASE_URL`.
5. Переконатись, що в PostgreSQL є права на створення/оновлення таблиць
   (`idempotency_keys`, `telegram_message_map`, `order_workflow_state`, `dead_letters`).
6. Перевірити актуальний PDF pipeline за [docs/CURRENT_PDF_PIPELINE.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/CURRENT_PDF_PIPELINE.md):
   - `OFFWHITE_HEX=F7F6F2`
   - `RASTERIZE_DPI=800`
   - `RASTERIZE_DPI_HIGH_DETAIL=1200`
   - `ORDER_QUEUE_CONCURRENCY=2`
   - `RASTERIZE_CONCURRENCY=2`
   - `PDF_HIGH_DETAIL_SKUS_PATH=config/business-rules/high-detail-skus.json`

## 1.1 Поточний порядок локального запуску
Поточний рекомендований порядок:
1. Підняти локальну PostgreSQL.
2. Пройти ручне інтеграційне тестування без webhook:
   - взяти test order;
   - опрацювати його вручну локально;
   - перевірити PDF, caption і Telegram delivery.
3. Тільки після цього налаштовувати webhook-и.

Примітка по shell:
- для локальних `npm run ...` сценаріїв, які читають `.env`, використовувати:
  `set -a; source .env; set +a;`
- простого `source .env` недостатньо для export змінних у дочірні процеси.

Що вже підтверджено live:
- `KeyCRM API` доступний;
- `Telegram Bot API` доступний;
- `lnk.ua` і `cutt.ly` доступні;
- `Spotify scannables` доступний.

Що ще не потрібно для цього етапу:
- `KEYCRM_WEBHOOK_SECRET`
- `TELEGRAM_REACTION_SECRET_TOKEN`
- production webhook endpoint

Мінімальний набір для no-webhook локального інтеграційного тесту:
- `DATABASE_URL`
- `KEYCRM_TOKEN`
- `TELEGRAM_BOT_TOKEN`
- destination для `ОБРОБКА`
- destination для `ЗАМОВЛЕННЯ`

Покроковий реальний сценарій без старту з webhook окремо описаний у
[LOCAL_REAL_MODE_TESTING.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/LOCAL_REAL_MODE_TESTING.md).

## 2. Запуск
1. `npm run check`
2. `npm run build`
3. `npm start`

Очікуваний стан:
- `/health` повертає `ok: true`;
- у логах є `server_started`;
- у логах немає помилок ініціалізації PostgreSQL schema;
- `storage_cleanup_completed` з'являється після старту.

## 2.1 Docker Compose: local (тільки БД + optional UI)
1. Підняти PostgreSQL:
   - `docker compose -f docker-compose.local.yml up -d`
   - якщо `5432` уже зайнятий іншим локальним контейнером:
     `LOCAL_POSTGRES_PORT=5433 docker compose -f docker-compose.local.yml up -d`
2. Опційно підняти pgAdmin:
   - `docker compose -f docker-compose.local.yml --profile tools up -d`
3. Для локального запуску застосунку з хоста встановити:
   - `DATABASE_URL=postgres://custom_gifts:custom_gifts@127.0.0.1:5432/custom_gifts_bot`
   - або, якщо використовується alternate host-port:
     `DATABASE_URL=postgres://custom_gifts:custom_gifts@127.0.0.1:5433/custom_gifts_bot`

## 2.1.1 Telegram prerequisites для локального інтеграційного тесту
Для ручного no-webhook тестування потрібні:
- один Telegram bot;
- одна `supergroup`;
- мінімум 2 topic-гілки:
  - `ОБРОБКА`
  - `ЗАМОВЛЕННЯ`

Опційно:
- окремий `ops` topic або окремий ops chat.

Примітка:
- для першого локального етапу не обов'язково підключати reaction webhook;
- але destination для `ОБРОБКА` і `ЗАМОВЛЕННЯ` повинні бути відомі боту.

## 2.1.2 Тест одного замовлення без зовнішнього webhook
Цей сценарій дозволяє прогнати один order через повний local processing path:
- ручний trigger `POST /webhook/keycrm`;
- генерація PDF;
- відправка в Telegram topic `ОБРОБКА`;
- перевірка caption/preview/files;
- ручна симуляція reaction update;
- copy у topic `ЗАМОВЛЕННЯ`.

Важливо:
- замовлення в CRM повинно бути на статусі `Матеріали = 20`;
- якщо order у CRM має інший статус, worker його пропустить;
- для повторного trigger того самого order потрібно міняти `source_uuid` або `updated_at`, інакше спрацює webhook idempotency;
- для повного чистого rerun того самого order потрібно також скинути operational state через `npm run test:orders:reset-state`.

Кроки:
1. Підняти локальну БД:
   - `LOCAL_POSTGRES_PORT=5433 docker compose -f docker-compose.local.yml up -d postgres`
2. Завантажити `.env`:
   - `source .env`
3. Запустити сервіс:
   - `npm run dev`
4. В іншому терміналі вручну викликати локальний KeyCRM webhook:

```bash
curl -sS -X POST http://127.0.0.1:3000/webhook/keycrm \
  -H 'Content-Type: application/json' \
  -d '{
    "event": "order.change_order_status",
    "context": {
      "id": 29068,
      "status_id": 20,
      "updated_at": "2026-04-02T12:00:00Z",
      "source_uuid": "manual-test-29068-run-1"
    }
  }'
```

Очікування:
- HTTP-відповідь `200`;
- у логах є `order_intake_processed`, `order_pdf_pipeline_completed`, `order_telegram_delivery_completed`;
- у topic `ОБРОБКА` з'являються preview і PDF-файли;
- у БД з'являються записи в `telegram_message_map`.

Корисна перевірка message map:

```bash
PGPASSWORD=custom_gifts psql -h 127.0.0.1 -p 5433 -U custom_gifts -d custom_gifts_bot \
  -c "SELECT order_id, chat_id, message_id, created_at FROM telegram_message_map WHERE order_id='29068' ORDER BY created_at ASC, message_id ASC;"
```

Примітка:
- workflow reaction прив'язаний до PDF-повідомлень, не до preview.

## 2.1.3 Реакційний тест без зовнішнього Telegram webhook
У no-webhook режимі справжня реакція в Telegram не дійде до локального сервісу автоматично.
Тому для локального етапу reaction-flow тестується через ручний `POST /webhook/telegram`.

Примітка:
- сервіс приймає і `message_reaction`, і `message_reaction_count`;
- для живих реакцій від користувачів основний update type це `message_reaction`;
- `message_reaction_count` не можна використовувати як єдиний trigger, бо для частини сценаріїв він приходить із затримкою.

Кроки:
1. Визначити `message_id` PDF-повідомлення для потрібного order через `telegram_message_map`.
2. Вручну відправити локальний Telegram update:

```bash
curl -sS -X POST http://127.0.0.1:3000/webhook/telegram \
  -H 'Content-Type: application/json' \
  -d '{
    "update_id": 900001,
    "message_reaction_count": {
      "chat": { "id": -1003710886298 },
      "message_id": 123,
      "reactions": [
        {
          "type": { "type": "emoji", "emoji": "❤️" },
          "total_count": 1
        }
      ]
    }
  }'
```

Очікування:
- HTTP-відповідь `202`;
- статус order у CRM змінюється на `22` (`Друк`);
- PDF-комплект копіюється з `ОБРОБКА` в `ЗАМОВЛЕННЯ`;
- у БД з'являються записи в `forwarding_events` і `order_workflow_state`.

Корисні перевірки:

```bash
PGPASSWORD=custom_gifts psql -h 127.0.0.1 -p 5433 -U custom_gifts -d custom_gifts_bot \
  -c "SELECT order_id, highest_stage_index, applied_status_id, updated_at FROM order_workflow_state WHERE order_id='29068';" \
  -c "SELECT order_id, stage_code, source_message_id, target_message_id, created_at FROM forwarding_events WHERE order_id='29068' ORDER BY created_at ASC;"
```

Якщо потрібно протестувати саме живу реакцію натисканням у Telegram, а не ручну симуляцію:
- треба або підняти реальний Telegram webhook;
- або додати polling-mode, якого зараз у сервісі немає.

## 2.2 Docker Compose: production (app + DB)
1. Підготувати `.env.production` (можна від [/.env.production.example](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/.env.production.example)).
2. Перевірити секрети:
   - `POSTGRES_PASSWORD`
   - `KEYCRM_TOKEN`
   - `TELEGRAM_BOT_TOKEN`
   - `KEYCRM_WEBHOOK_SECRET`
   - `TELEGRAM_REACTION_SECRET_TOKEN`
   - `PDF_HIGH_DETAIL_SKUS_PATH` вказує на існуючий non-empty JSON array
3. Оновити код на сервері:
   - `git fetch --all --prune`
   - `git checkout main`
   - `git pull --ff-only`
4. Переконатись, що DNS для `APP_DOMAIN` вже вказує на сервер, а Traefik має доступ до external network `TRAEFIK_NETWORK`.
5. Переконатись, що Docker network для Traefik існує:
   - `docker network inspect proxy >/dev/null 2>&1 || docker network create proxy`
6. (Опційно) зупинити app-контейнери перед міграціями, щоб прибрати restart-loop noise:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production stop receiver order-worker reaction-worker`
7. Підняти PostgreSQL:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production up -d postgres`
8. Прогнати міграції:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production --profile ops run --rm migrate`
9. Підняти прод-сервіси:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build --scale order-worker=2 receiver order-worker reaction-worker`
10. Перевірити стан контейнерів:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production ps`
11. Перевірити health (через Traefik і зовні):
   - `curl -sk https://127.0.0.1/health -H 'Host: <APP_DOMAIN>'`
   - `curl -fsS https://<APP_DOMAIN>/health`
12. Перезапуск після наступних оновлень коду (спершу подивитися поточну кількість `order-worker`; перший деплой плану ресурсів 2026-12 робити не так, а за 2.2.0):
   - `docker compose -f docker-compose.prod.yml --env-file .env.production ps order-worker`
   - `docker compose -f docker-compose.prod.yml --env-file .env.production up -d --build --scale order-worker=2 receiver order-worker reaction-worker`

Примітки:
- `--scale order-worker=2` у кроках 9 і 12 обов'язковий: у `docker-compose.prod.yml` кількість реплік не задана, і без прапорця compose лишить один `order-worker`. `2` воркери з `cpus: 1.0` задані планом ресурсів 2026-12-03 (до нього було `4` без ліміту CPU); якщо `ps` показав інше число, а план не змінювався, з'ясувати чому, перш ніж підставляти його (так само в 4.2.2);
- ліміти ресурсів і пули БД кожної ролі задані в `docker-compose.prod.yml` і описані в `docs/OPERATIONS.md` 11.1; `DATABASE_POOL_MAX` з `.env.production` діє лише на `migrate`;
- перестворення або рестарт `postgres` обриває з'єднання, і всі Node-процеси cgbot завершуються з кодом 1 (у пулу `pg` немає обробника `error`), а потім піднімаються через `restart: unless-stopped`. Задача, що була в роботі, повернеться в чергу приблизно через 10 хв (lease `QUEUE_JOB_TIMEOUT_MS` від останнього heartbeat) і втратить одну спробу. Тому `postgres` перестворювати лише з порожньою чергою і в тихий час, порядком із 2.2.0. `up` і `run` без `--no-deps` перестворюють `postgres`, якщо його конфіг у compose змінився;
- production image already includes `tzdata`, `ghostscript` і compiled `dist/scripts/*`;
- app services run with `init: true`, що важливо для дочірніх процесів PDF pipeline;
- operational scripts on the server should be executed from the container through `npm run ...`, not through `tsx src/...`.
- для `/health` використовуйте `GET`; `curl -I` (HEAD) може давати `404`, бо endpoint обробляється як `GET`.

### 2.2.0 Перший деплой плану ресурсів 2026-12 (одноразово)
Цей деплой змінює `command` і `mem_limit` у `postgres`, тому кроки 6–12 вище не підходять: будь-який `up` чи `run` без `--no-deps` перестворить `postgres` посеред роботи. Міграцій у цьому деплої немає. Потрібен Docker Compose 2.1 або новіший (`--wait`). Усе з `<APP_DIR>`, `compose` нижче означає `docker compose -f docker-compose.prod.yml --env-file .env.production`.

1. Записати поточний коміт (`git log --oneline -1`), це `<PREV_SHA>` для відкату. Потім `git pull --ff-only` (крок 3).
2. Тег відкату з образу, який зараз працює у воркерах, і збірка нового образу (контейнери не чіпає):
   - `docker tag "$(docker inspect -f '{{.Image}}' cgbot-prod-order-worker-1)" custom-gifts-bot:rollback-<YYYYMMDD> && compose build order-worker`
3. Бекап БД:
   - `mkdir -p ~/cgbot-backups && compose exec -T postgres pg_dump -U "${POSTGRES_USER:-custom_gifts}" -d "${POSTGRES_DB:-custom_gifts_bot}" -Fc > ~/cgbot-backups/cgbot-<YYYYMMDD>.dump && ls -lh ~/cgbot-backups/`
4. У тихий час переконатися, що черга порожня:
   - `compose exec -T postgres psql -U "${POSTGRES_USER:-custom_gifts}" -d "${POSTGRES_DB:-custom_gifts_bot}" -At -c "BEGIN TRANSACTION READ ONLY; SELECT status, count(*) FROM queue_jobs WHERE status IN ('queued', 'running') GROUP BY 1; ROLLBACK;"`
   - очікування: між `BEGIN` і `ROLLBACK` порожньо.
5. Вікно приблизно на хвилину: вебхуки KeyCRM у цей час не приймаються.
   - `compose stop receiver order-worker reaction-worker && compose up -d --no-deps --wait postgres && compose up -d --no-build --no-deps --scale order-worker=2 receiver order-worker reaction-worker && compose ps`
6. Перевірити: усі контейнери `healthy`, `compose exec -T postgres psql -U "${POSTGRES_USER:-custom_gifts}" -d "${POSTGRES_DB:-custom_gifts_bot}" -Atc "SHOW max_connections"` дає `40`, `/health` ззовні (крок 11).

Відкат (повертає старий compose, образ і 4 воркери; `--scale order-worker=4` з новим compose дав би 4 воркери з `cpus: 1.0`, тобто не стару поведінку):
- `git checkout <PREV_SHA> -- docker-compose.prod.yml && docker tag custom-gifts-bot:rollback-<YYYYMMDD> custom-gifts-bot:prod && compose stop receiver order-worker reaction-worker && compose up -d --no-deps --wait postgres && compose up -d --no-build --no-deps --scale order-worker=4 receiver order-worker reaction-worker`
- після відкату робоча копія має змінений `docker-compose.prod.yml`; перед наступним `git pull` повернути його: `git checkout -- docker-compose.prod.yml`;
- дамп із кроку 3 потрібен лише якщо дані пошкоджені (`pg_restore`); том `postgres` при перестворенні не змінюється.

### 2.2.1 Якщо після оновлення сервіси падають у restart-loop
1. Перевірити логи `receiver/order-worker/reaction-worker`.
2. Якщо є помилка `Missing migration ...`, повторно застосувати:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production --profile ops run --rm migrate`
3. Перевірити таблицю міграцій:
   - `docker compose -f docker-compose.prod.yml --env-file .env.production exec -T postgres psql -U "${POSTGRES_USER:-custom_gifts}" -d "${POSTGRES_DB:-custom_gifts_bot}" -c "SELECT filename, applied_at FROM schema_migrations ORDER BY filename;"`

### 2.2.2 Production ops/test commands from the container
Snapshot statuses:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:orders:snapshot -- --order-ids=29068,29069`

Set test status:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:orders:set-status -- --order-ids=29068 --status-id=20`

Manual order trigger:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:order:trigger -- --order-id=29068`

Reset one order:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:orders:reset-state -- --order-ids=29068 --include-history`

Reset whole regression set:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:orders:reset-state -- --include-history`

Restore statuses:
- `docker compose -f docker-compose.prod.yml --env-file .env.production exec receiver npm run test:orders:restore -- --snapshot=artifacts/order-status-snapshots/<snapshot-file>.json`

### 2.3 Production webhook values
- KeyCRM webhook URL:
  `https://<APP_DOMAIN>/webhook/keycrm?secret=<KEYCRM_WEBHOOK_SECRET>`
- Telegram webhook URL:
  `https://<APP_DOMAIN>/webhook/telegram`
- Telegram `setWebhook`:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<APP_DOMAIN>/webhook/telegram",
    "secret_token": "<TELEGRAM_REACTION_SECRET_TOKEN>",
    "allowed_updates": ["message_reaction", "message_reaction_count"],
    "drop_pending_updates": true
  }'
```

## 3. Що перевірити після старту
1. Тестовий webhook KeyCRM створює job у `order_intake`.
2. Тестове замовлення на статусі `Матеріали` відправляється у гілку `ОБРОБКА`.
3. У БД з'являються записи в `telegram_message_map` і `order_workflow_state`.
4. Реакція `1 ❤️` змінює статус на `Друк` і запускає пересилання в `ЗАМОВЛЕННЯ`.
5. Реакція `👍` у поточному релізі не виконує переходу (pilot-disabled).
6. Для QR shortener працює в порядку:
   - primary `lnk.ua`;
   - fallback `cutt.ly`.
7. Для read-only перевірки бізнес-логіки по фіксованих order ID використовувати [LOCAL_ORDER_BUSINESS_TESTING.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/LOCAL_ORDER_BUSINESS_TESTING.md).
8. Для order без `_tib_design_link_1` або без тексту engraving/sticker:
   - PDF pipeline не стартує;
   - order одразу переходить у `Без файлу` (`40`);
   - в processing і ops chat приходить `error` alert;
   - запису в `dead_letters` бути не повинно.
9. Для order, де `_tib_design_link_1` є, але CDN/TeeInBlue віддає `403/404`:
   - PDF pipeline зупиняється без retry;
   - CRM статус не змінюється;
   - PDF у `ОБРОБКА` не з'являються;
   - в processing і ops chat приходить `Не вдалося сформувати PDF`;
   - запису в `dead_letters` бути не повинно.
10. Для order з проблемним білим фоном:
   - poster проходить один основний white cleanup pass на ефективному DPI замовлення;
   - після CMYK конверсії виконується residual near-white postcheck;
   - якщо residual перевищує поріг — один aggressive retry pass, після якого повторна CMYK конверсія;
   - у лозі `pdf_pipeline_finished` поле `finalPreflightCorrectedPixels` — кількість пікселів, виправлених finalPreflight (у Telegram caption метрики білого не виводяться).
11. Для preview-повідомлення в `ОБРОБКА`:
   - перше preview має містити блок `Кількість` у форматі `<SKU> × N шт`;
   - в кількість входять базові товари (позиції без `_parentKey`);
   - аддони (`_parentKey`) окремими рядками в блоці `Кількість` не дублюються.
12. Для PDF з QR або Spotify кодом:
   - QR коди рендеруються на 600 DPI-еквіваленті цільового фізичного розміру (A5 ~472px, A4 ~709px) замість дефолтного ~100px;
   - Spotify коди також масштабуються на тій же DPI-еквіваленті, усуваючи downsampling з API 640px;
   - коди повинні виглядати чіткими без видимих upscaling артефактів.
13. Для order з коментарем клієнта (`buyer_comment` у KeyCRM):
   - caption PDF закінчується блоком `Коментар клієнта:` з цим текстом;
   - після `❤️` коментар приходить у `ЗАМОВЛЕННЯ` разом із PDF;
   - без коментаря блоку немає.

## 4. Реакція на інциденти
### 4.1 Deterministic missing-file
Ознаки:
- у логах `order_intake_missing_file_detected`;
- у CRM order одразу переходить у `40`;
- у processing і ops chat приходить alert;
- запису в `dead_letters` немає.

Дії:
1. Відкрити order у CRM.
2. Перевірити, чого саме бракує:
   - `_tib_design_link_1`;
   - тексту engraving;
   - тексту sticker.
3. Виправити дані в order/source.
4. Повернути order у `20` і повторити intake.

### 4.1.1 Deterministic source-unavailable (`403/404`)
Ознаки:
- у логах `order_intake_missing_file_detected`;
- `_tib_design_link_1` у payload є;
- download source PDF повертає `403` або `404`;
- CRM статус не змінюється;
- у processing і ops chat приходить `Не вдалося сформувати PDF`;
- запису в `dead_letters` немає.

Дії:
1. Відкрити order у CRM і скопіювати `_tib_design_link_1`.
2. Перевірити URL з production сервера.
3. Відновити source PDF у TeeInBlue/Shopify.
4. Повторити intake без очікування retry/DLQ.

### 4.2 Queue/DLQ
Ознаки:
- у логах `queue_dead_letter_recorded`;
- у БД з'являються записи в `dead_letters`;
- в ops-чат приходить `[CRITICAL]`.

Дії:
1. Відкрити останній запис у DLQ.
2. Визначити `failureKind` (`pdf_generation` або `telegram_delivery`). Якщо `failureKind` порожній, а `error` починається з `CRM request failed (401)`, діяти за 4.2.2.
3. Виправити причину.
4. Повторно відправити замовлення: через CRM (персонал повертає статус `20`) або синтетичним webhook без зміни статусу в CRM, див. 4.2.2.

### 4.2.1 Як зараз працює retry
Принцип простий:
1. worker кидає помилку;
2. queue дивиться, чи вона `retryable`;
3. якщо так і ліміт спроб не вичерпаний, job повертається в `queued`;
4. якщо ні, job завершується як failed / DLQ path.

Поточні ліміти:
- `order_intake`: до `3` спроб
- `reaction_intake`: до `2` спроб

Retry є для:
- timeout / network error;
- `429/5xx` від Telegram;
- тимчасових CRM/PDF збоїв.

Retry немає для:
- немає `_tib_design_link_1`;
- немає тексту engraving/sticker;
- source PDF URL повертає `403/404`.

### 4.2.2 Ротація KEYCRM_TOKEN і повтор замовлень з DLQ
Коли застосовувати: ключ API KeyCRM перевипустили або відкликали, і замовлення падають у DLQ з `401`.
Ротацію токена (кроки 1-7) виконано на проді 28.11.2026. Повтор того самого payload того дня робили inline-скриптом (див. примітку після кроку 10); команди кроків 8-10 звірено з кодом, SQL кроку 8 перевірено на локальній БД зі схемою з `migrations/`. Замовлення, які персонал уже перевів у «Друк», воркер пропустив, як і очікується.

Ознаки:
- receiver приймає webhook: у логах є `keycrm_webhook_intake` з `"enqueued":1`;
- одразу після цього воркер пише `queue_dead_letter_recorded` з `"errorType":"CrmApiError"`, `"failureKind":null` і `error`, що починається з `CRM request failed (401)` (28.11.2026 було `CRM request failed (401): Unauthenticated`; хвіст береться з тіла відповіді KeyCRM);
- в ops-чат приходить `[CRITICAL]` `Job moved to DLQ`;
- статус у CRM не змінюється і лишається `20`: для порожнього `failureKind` DLQ-обробник статус не чіпає;
- retry немає: CRM-клієнт повторює лише `408/429/5xx`, тому `401` іде в DLQ з першої спроби;
- реакції в Telegram теж не переводять замовлення в `22`, бо reaction-worker ходить у CRM тим самим токеном.

Не плутати з невалідним `KEYCRM_WEBHOOK_SECRET`: тоді receiver відповідає KeyCRM `401 Invalid KeyCRM webhook secret.` без жодного рядка в логах, `keycrm_webhook_intake` немає, у логах просто тиша.

Швидка перевірка сценарію:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production logs --since 24h order-worker | grep '"event":"queue_dead_letter_recorded"' | grep -c 'CRM request failed (401)'
```

Число більше `0` означає цей сценарій.

Перед початком:
- `<APP_DIR>`: директорія проєкту на сервері, де лежать `docker-compose.prod.yml` і `.env.production`;
- команди виконувати по одній і звіряти вивід з очікуванням; кроки 1-4 виконувати в одній shell-сесії, бо новий ключ лежить у змінній сесії;
- до кроку 6 записати час першого `401` (з логів або ops-чату): `--force-recreate` видаляє старі контейнери разом з їхніми логами, а час потрібен у кроці 8;
- новий ключ видає власник акаунта KeyCRM; у логи, чат і документи ключ не копіювати.

Що перестворюємо і що ні:
- `order-worker` і `reaction-worker` ходять у KeyCRM, їх треба перестворити: `env_file` читається лише при створенні контейнера, `docker compose restart` новий токен не підхопить;
- `receiver` у KeyCRM не ходить (лише приймає webhook і пише в чергу), тому його не чіпаємо і не втрачаємо webhook під час ротації;
- наслідок: у контейнері `receiver` лишається старий токен до наступного деплою, тому ops-скрипти, які викликають KeyCRM (`test:orders:snapshot`, `test:orders:set-status`, `test:orders:restore`), до того часу запускати через `exec order-worker`, а не `exec receiver`. `test:order:trigger` у CRM не ходить, його запускати з `receiver`;
- так було після ротації 28.11.2026: `receiver` не перестворювали, у ньому лишався старий токен, і GET у KeyCRM з цього контейнера повертав `401`, поки деплой 30.11.2026 не перестворив `receiver`. Тому read-only запити до KeyCRM на сервері (перевірка замовлення, `test:orders:snapshot`) робити з `order-worker`: його перестворюють при кожній ротації, і в ньому завжди поточний токен.

Кроки ротації:
1. Ввести новий ключ у змінну сесії (значення не виводиться і не потрапляє в history):

```bash
read -rs NEW_KEYCRM_TOKEN && export NEW_KEYCRM_TOKEN && echo "len=${#NEW_KEYCRM_TOKEN}"
```

Очікування: `len=` більше `0`. Довжину запам'ятати для кроків 5 і 7.

2. Перевірити новий ключ до заміни. Вивід лише HTTP-код; заголовок з токеном іде в curl через stdin, а не в аргументах процесу. `<ORDER_ID>`: будь-яке замовлення з DLQ.

```bash
cd <APP_DIR> && KEYCRM_API_BASE_URL="$(grep -m1 '^KEYCRM_API_BASE=' .env.production | cut -d= -f2-)" && printf 'Authorization: Bearer %s\n' "$NEW_KEYCRM_TOKEN" | curl -sS -o /dev/null -w 'http=%{http_code}\n' -H @- "${KEYCRM_API_BASE_URL%/}/order/<ORDER_ID>"
```

Очікування: `http=200`. `401` означає, що ключ скопійовано не повністю або він ще не активний: далі не йти, повторити крок 1.

3. Зробити бекап `.env.production` з тими ж правами:

```bash
cd <APP_DIR> && cp -p .env.production ".env.production.bak-$(date +%Y%m%d-%H%M%S)" && ls -l .env.production .env.production.bak-*
```

Очікування: поруч з'явився `.env.production.bak-<YYYYMMDD-HHMMSS>` того ж розміру і з тими ж правами. Його ім'я далі `<BACKUP_FILE>`, воно потрібне для відкату. Файл покривається `.gitignore` (`.env.*`).

4. Замінити рядок `KEYCRM_TOKEN=`. awk бере значення з оточення, тому воно не з'являється ні у виводі, ні в аргументах; інші рядки файлу, власник і права не змінюються.

```bash
cd <APP_DIR> && [ -n "$NEW_KEYCRM_TOKEN" ] && (umask 077 && awk 'BEGIN { t = ENVIRON["NEW_KEYCRM_TOKEN"] } /^KEYCRM_TOKEN=/ { print "KEYCRM_TOKEN=" t; n++; next } { print } END { exit (n == 1 ? 0 : 1) }' .env.production > .env.production.tmp) && cat .env.production.tmp > .env.production && rm -f .env.production.tmp && unset NEW_KEYCRM_TOKEN && echo replaced
```

Очікування: `replaced`, змінну з ключем прибрано. `umask 077` потрібен, бо в тимчасовому файлі всі секрети. Якщо `replaced` немає, `.env.production` не змінено (рядка `KEYCRM_TOKEN=` немає або їх кілька): видалити `.env.production.tmp` і розібратися з файлом вручну.

5. Перевірити файл без виводу значень:

```bash
cd <APP_DIR> && grep -c '^KEYCRM_TOKEN=' .env.production && awk '/^KEYCRM_TOKEN=/ { print "len=" length(substr($0, 14)) }' .env.production && [ "$(grep -v '^KEYCRM_TOKEN=' <BACKUP_FILE>)" = "$(grep -v '^KEYCRM_TOKEN=' .env.production)" ] && echo others_unchanged
```

Очікування: `1`, `len=` як у кроці 1, `others_unchanged` (усі інші рядки збігаються з бекапом; значення порівнюються в shell і не виводяться).

6. Подивитися поточну кількість воркерів і перестворити їх з новим env:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production ps order-worker reaction-worker
```

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production up -d --no-build --no-deps --force-recreate --scale order-worker=2 order-worker reaction-worker
```

Примітки:
- `--scale order-worker=2` обов'язковий: у `docker-compose.prod.yml` кількість реплік не задана, і без прапорця compose лишить один `order-worker`. Число з плану ресурсів 2026-12-03 (див. примітки до 2.2);
- `--force-recreate` потрібен, щоб контейнери перечитали `.env.production`;
- `--no-build` бере вже зібраний образ `custom-gifts-bot:prod`, код не змінюється;
- `--no-deps` не чіпає `postgres` і `receiver`;
- задачу, яка саме оброблялась, перестворення перерве; вона повернеться в роботу, коли спливе lease (до `QUEUE_JOB_TIMEOUT_MS`, типово 10 хв). Під час інциденту таких задач зазвичай немає, бо все падає на першому запиті в CRM.

7. Перевірити воркери і прибрати змінну:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production ps order-worker reaction-worker && docker compose -f docker-compose.prod.yml --env-file .env.production exec -T reaction-worker sh -c 'echo "len=${#KEYCRM_TOKEN}"'
```

Очікування: 2 контейнери `order-worker` і 1 `reaction-worker` у стані `running`, `len=` як у кроці 1.

Через кілька хвилин переконатися, що нових `401` немає:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production logs --since 10m order-worker reaction-worker | grep -c 'CRM request failed (401)'
```

Очікування: `0`.

Повтор замовлень з DLQ (персоналу не треба перекидати статуси в CRM):
Повтор робити лише після кроку 7, інакше повторені задачі знову впадуть у DLQ з `401`.

8. Скласти список замовлень для повтору (read-only). `<INCIDENT_START>`: час першого `401`, записаний до кроку 6, формат `YYYY-MM-DD HH:MM:SS+ZZ`. Якщо час не записано, взяти момент з запасом: зайві старі записи безпечні, бо воркер пропустить замовлення не в `20`, а вже доставлені відсіє `sent_after_dlq`.

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
BEGIN TRANSACTION READ ONLY;
WITH dlq AS (
  SELECT payload->>'orderId' AS order_id, MAX(recorded_at) AS last_dlq_at
  FROM dead_letters
  WHERE queue = 'order_intake'
    AND error LIKE 'CRM request failed (401)%'
    AND recorded_at >= '<INCIDENT_START>'
  GROUP BY 1
)
SELECT
  d.order_id,
  d.last_dlq_at,
  EXISTS (
    SELECT 1 FROM telegram_message_map tm
    WHERE tm.order_id = d.order_id AND tm.created_at > d.last_dlq_at
  ) AS sent_after_dlq,
  EXISTS (
    SELECT 1 FROM queue_jobs qj
    WHERE qj.queue_name = 'order_intake'
      AND qj.job_key = 'order:' || d.order_id
      AND qj.status IN ('queued', 'running')
  ) AS in_queue
FROM dlq d
ORDER BY d.last_dlq_at;
ROLLBACK;
SQL
```

Очікування: по рядку на замовлення. Повторювати лише рядки з `sent_after_dlq = f` і `in_queue = f`: перші вже отримали комплект після DLQ (наприклад, персонал перекинув статус за 4.2), другі вже в черзі.

9. Пробний повтор одного замовлення:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production exec -T receiver npm run --silent test:order:trigger -- --order-id=<ORDER_ID> --app-base-url=http://127.0.0.1:3000 </dev/null
```

Очікування: `status=200` і в тілі відповіді `"enqueued":1`. Потім перевірити обробку:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production logs --since 15m order-worker | grep '"orderId":"<ORDER_ID>"' | grep -o '"event":"[a-z_]*"'
```

Очікування: `order_intake_processed`, `order_pdf_pipeline_completed`, `order_telegram_delivery_completed`, а комплект з'являється в `ОБРОБКА`. Інші можливі результати:
- `order_intake_skipped_by_order_status`: замовлення вже не в `20`, нічого не надіслано, це нормально;
- `order_intake_missing_file_detected`: у замовленні бракує файлу або тексту, воркер штатно перевів його в «Без файлу» (`40`), далі за 4.1.

10. Повтор решти списку з кроку 8:

```bash
cd <APP_DIR> && for id in <ORDER_ID_1> <ORDER_ID_2> <ORDER_ID_N>; do echo "order=$id"; docker compose -f docker-compose.prod.yml --env-file .env.production exec -T receiver npm run --silent test:order:trigger -- --order-id="$id" --app-base-url=http://127.0.0.1:3000 </dev/null | grep -o -E '^status=[0-9]+|"(enqueued|queueDeduplicated|idempotentDuplicates)":[0-9]+'; done
```

Очікування на кожне замовлення: `status=200` і `"enqueued":1`.
- `"queueDeduplicated":1`: замовлення вже в черзі, друга задача не створена;
- `status=503`: найчастіше черга повна (`queue_overflow`, ліміт `ORDER_QUEUE_MAX_SIZE`, типово `200`), повторити ці замовлення пізніше; причину видно в полі `errors`, якщо запустити команду з кроку 9 без фільтра.

Підсумок за останню годину:

```bash
cd <APP_DIR> && docker compose -f docker-compose.prod.yml --env-file .env.production logs --since 1h order-worker | grep -o -E '"event":"(order_telegram_delivery_completed|order_intake_skipped_by_order_status|order_intake_missing_file_detected|queue_dead_letter_recorded)"' | sort | uniq -c
```

Очікування: сума `order_telegram_delivery_completed`, `order_intake_skipped_by_order_status` і `order_intake_missing_file_detected` дорівнює кількості повторених (з поправкою на звичайні замовлення за годину), нових `queue_dead_letter_recorded` немає.

28.11.2026 той самий запит слали inline-скриптом `node -` у контейнері `receiver` (POST на `/webhook/keycrm`, заголовок `x-keycrm-webhook-secret` з env контейнера, унікальний `status_changed_at`). `test:order:trigger` робить те саме штатно: секрет бере з конфігу і в консоль його не виводить.

Чому повтор безпечний:
1. Новий idempotency key. Ключ рахується як sha1 від `event`, `orderId`, `status_id`, `status_changed_at` або `updated_at`, `source_uuid` (`src/modules/webhook/keycrm-webhook-payload.ts`). `test:order:trigger` ставить `updated_at` = поточний час і унікальний `source_uuid` (`manual-trigger-<ORDER_ID>-<uuid>`), тому ключ щоразу новий і запит не відкидається як `idempotentDuplicates`. Ключ оригінального webhook лишається в `idempotency_keys`, тому повторна відправка того самого payload, який слав KeyCRM, нічого не дасть.
2. Черга дедупить лише живі задачі. `job_key = order:<ORDER_ID>` унікальний тільки серед `queued` і `running` (`src/modules/queue/db-queue.service.ts`). Задача в DLQ має статус `dead_letter` і нову не блокує; якщо замовлення вже в черзі, відповідь буде `"queueDeduplicated":1`, другої задачі не буде.
3. Воркер двічі перевіряє статус «Матеріали» (`src/workers/order-intake-worker.ts`): спершу `status_id` з webhook, потім актуальний статус з CRM. Якщо персонал уже перевів замовлення далі (наприклад, у «Друк» `22`), буде `order_intake_skipped_by_order_status` і нічого не надішлеться. `20` береться з `materialsStatusId` у `config/business-rules/reaction-status-rules.json`; `test:order:trigger` за замовчуванням шле `status_id=20`, тож якщо значення в правилах змінять, додати `--status-id=<STATUS_ID>`.
4. Без `--force`. Прапорець `--force` (`context.force = true`) вимикає обидві перевірки статусу, для повтору DLQ його не використовувати.
5. Межа захисту: воркер не дивиться в `telegram_message_map`. Якщо замовлення ще в `20`, але комплект уже надіслано після DLQ, повтор надішле дубль; тому крок 8 відсіює `sent_after_dlq = t`. Для DLQ з `401` до Telegram нічого не доходило: `getOrder` у CRM іде першим, до генерації PDF.

Відкат:
- Крок 2 показав не `200`: файл не змінювався, відкат не потрібен.
- Після кроків 4-7 щось пішло не так (зламаний рядок, воркери не стартують): повернути бекап і повторити команду перестворення з кроку 6.

```bash
cd <APP_DIR> && cat <BACKUP_FILE> > .env.production && grep -c '^KEYCRM_TOKEN=' .env.production
```

Очікування: `1`. Застереження: старий ключ уже відкликано, тому з бекапом воркери знову отримуватимуть `401`. Відкат лише повертає файл у відомий стан; виправлення: правильний новий ключ і кроки 1-7 заново.
- Повтор (кроки 9-10) не відкочується: надіслані в `ОБРОБКА` повідомлення лишаються. Сам повтор статус у CRM не ставить, але при новій помилці воркер штатно переведе замовлення в «Без файлу» (`40`) або в «Немає в тг» (`59`), як для будь-якого замовлення. Дубль, якщо з'явився, видалити в Telegram вручну.
- `<BACKUP_FILE>` містить старий токен: права ті самі, що в `.env.production`; видалити, коли новий ключ підтверджено.

Реакції за час інциденту: reaction-worker теж отримував `401`, тому реакції могли впасти в DLQ `reaction_intake`. Там помилка обгорнута (`errorType` = `ReactionProcessingError`, `failureKind` = `reaction_processing`, `error` = `Failed to update CRM order status from reaction: CRM request failed (401)...`). Цей розділ їх не повторює: перевірити записи в `dead_letters` з `queue = 'reaction_intake'` і `error LIKE '%CRM request failed (401)%'` і вирішити окремо (наприклад, перевести статус у CRM вручну).

### 4.3 Telegram недоступний / rate limit
Ознаки:
- помилки `Telegram ... failed (429/5xx)`;
- затримки доставки.
- `Preview warning: ...` у логах (коли preview не доставилось, але PDF-файли пішли).

Дії:
1. Перевірити доступність Telegram API з сервера.
2. Тимчасово зменшити `ORDER_QUEUE_CONCURRENCY`.
3. За потреби підвищити `TELEGRAM_REQUEST_RETRIES`.

### 4.4 CRM API помилки
Ознаки:
- `CrmApiError`, `crm_retry`.

Дії:
1. Перевірити токен і доступність KeyCRM. Якщо помилка `CRM request failed (401)`, ключ перевипущено або відкликано: діяти за 4.2.2.
2. Перевірити `KEYCRM_API_BASE`.
3. Дочекатися автоматичних retry; при вичерпанні - переглянути DLQ.

### 4.5 Spotify / PDF source URL помилки
Ознаки:
- `Spotify ... failed ...`;
- `Failed to download poster PDF (...)`.

Дії:
1. Перевірити валідність посилання в замовленні.
2. Перевірити доступність `scannables.scdn.co` і джерела PDF з production сервера.
3. За потреби тимчасово підвищити:
   - `SPOTIFY_REQUEST_RETRIES`;
   - `PDF_SOURCE_REQUEST_RETRIES`.
4. Якщо poster source повертає `403/404`, це deterministic кейс:
   - retry не буде;
   - DLQ не буде;
   - треба виправляти source URL/доступність файлу, а не чекати автоматичного recovery.

### 4.6 URL shortener помилки (`lnk.ua` / `cutt.ly`)
Ознаки:
- `shortener primary failed` у логах;
- попередження про fallback або відсутність short URL.

Дії:
1. Перевірити доступність `lnk.ua`.
2. Переконатися, що fallback на `cutt.ly` працює.
3. Якщо обидва сервіси недоступні, зафіксувати інцидент в ops-чат і тимчасово працювати без скорочення за аварійним правилом.

## 5. Recovery
1. Якщо сервіс перезапущено:
   - idempotency, message-map і DLQ зберігаються в PostgreSQL;
   - обробка продовжується з нових webhook подій.
2. Якщо згенеровані файли накопичились:
   - retention-cleanup працює автоматично за `OUTPUT_RETENTION_HOURS` і `TEMP_RETENTION_HOURS`;
   - фінальні PDF не видаляються одразу після відправки в Telegram, а очищуються по retention-політиці;
   - технічні temp-артефакти додатково чистяться всередині PDF pipeline.

## 6. Rollback
1. Зупинити поточний процес.
2. Повернути попередній стабільний build.
3. Відновити попередній `.env`.
4. Переконатись, що `/health` знову `ok`.
