# Production, черги, логування і відмовостійкість

## 0. Поточний стан реалізації
Вже реалізовано в TS:
- queue retry policy (`maxAttempts`, `retryBaseMs`, `shouldRetry`);
- persistent DLQ (PostgreSQL table `dead_letters`);
- ops-alert повідомлення в окремий Telegram чат (`TELEGRAM_OPS_CHAT_ID`);
- failure-status flow:
  - deterministic `missing file` до PDF pipeline:
    - немає `_tib_design_link_1`, але є preview -> тільки alert `Не вдалося сформувати PDF`, без зміни CRM-статусу;
    - немає `_tib_design_link_1` і немає preview -> `missingFileStatusId` без retry / DLQ;
    - немає тексту engraving/sticker -> `missingFileStatusId` без retry / DLQ;
  - deterministic `source unavailable` (`_tib_design_link_1` є, але CDN дає `403/404`) -> без retry / DLQ і без зміни CRM-статусу;
  - `pdf_generation` -> `missingFileStatusId`;
  - `telegram_delivery` -> `missingTelegramStatusId`;
- storage retention cleanup для `OUTPUT_DIR` і `TEMP_DIR`.

## 0.1 Простий order flow
- webhook з KeyCRM приходить у `receiver`
- `receiver` кладе order у `order_intake`
- `order-worker` тягне order з CRM і будує `layout plan`
- далі можливі 3 ранні сценарії:
  - немає `_tib_design_link_1`:
    - якщо є `preview` -> CRM статус не змінюємо, тільки шлемо alert
    - якщо `preview` немає -> одразу `40 / Без файлу`
  - немає тексту engraving/sticker -> одразу `40 / Без файлу`
  - source URL є, але CDN/TeeInBlue дає `403/404` -> CRM статус не змінюємо, тільки шлемо alert
- якщо ранніх блокерів немає, генеруємо PDF
- preview + PDF летять у `ОБРОБКА`
- перше preview показує:
  - блок `Кількість` (`<SKU> × N шт`) для базових товарів;
  - тексти engraving/sticker, якщо вони є;
- аддони з `_parentKey` не дублюються як окремі рядки в блоці `Кількість`
- у sticker emoji автоматично вирізаються; якщо після цього текст порожній, sticker вважається `без тексту`
- caption PDF закінчується блоком `Коментар клієнта:` (поле `buyer_comment` з `GET /order/{id}`), якщо клієнт залишив коментар; коментар читається один раз при обробці, пізніші правки в KeyCRM у Telegram не потрапляють
- після `❤️` order переходить у `Друк`, а PDF копіюються в `ЗАМОВЛЕННЯ` разом із caption, тобто і з коментарем клієнта

## 1. Як має працювати webhook у production
- KeyCRM надсилає webhook у receiver.
- Receiver валідовує запит.
- Receiver створює idempotency key.
- Receiver ставить job у queue.
- Receiver швидко відповідає:
  - `200` для KeyCRM webhook;
  - `202` для Telegram webhook.
- Важка обробка виконується worker-процесом, а не в HTTP request.

## 2. Чому так
Основна важка частина системи:
- fetch order
- завантаження PDF
- rasterization
- recolor
- CMYK conversion
- QR embed
- Telegram send

Це не можна надійно тримати всередині HTTP webhook handler, бо:
- будуть довгі відповіді;
- можуть бути timeout;
- падіння Ghostscript або PDF-pass може обірвати весь request;
- складно робити retry predictably.

## 3. Рекомендована queue-модель
- Intake queue
  - приймає order webhook.
- Order processing queue
  - повна обробка бізнес-логіки замовлення.
- PDF queue
  - окрема важка стадія з low concurrency.
- Telegram queue
  - доставка матеріалів і прев'ю.
- Reaction queue
  - обробка workflow-реакцій (`❤️`, `👍`).
  - у поточній реалізації примусово серіалізована (`concurrency = 1`) для уникнення race condition по статусам CRM.
- Forwarding queue
  - пересилання/копіювання матеріалів у гілку `ЗАМОВЛЕННЯ` після `1 ❤️`.
- Dead-letter queue
  - задачі, які не пройшли після всіх retry.

## 4. Retry policy
- CRM fetch/update
  - короткі retry з exponential backoff.
- Spotify short-link / scannable SVG
  - timeout + retry з backoff.
- URL shortener (`lnk.ua` primary, `cutt.ly` fallback)
  - timeout + retry + automatic provider fallback.
- Poster source PDF download
  - timeout + retry з backoff.
- Telegram send
  - retry на rate limit і transient network errors.
- PDF generation
  - обережний retry тільки на transient помилках;
  - на deterministic missing-file кейсах PDF взагалі не стартує.

Простіше:
- retry є тільки для тимчасових помилок;
- якщо система точно розуміє, що order зараз не може бути оброблений, retry не робиться.

## 5. Що вважати deterministic помилкою
- відсутній source PDF
- замовлено engraving/sticker, але текст відсутній
- source URL є, але CDN/TeeInBlue повертає `403/404`
- відсутній потрібний mapping SKU
- конфігурація placement поза межами сторінки
- відсутній обов'язковий файл шрифту

## 5.1 Deterministic missing-file path
Для таких кейсів:
- відсутній `_tib_design_link_1`;
- замовлено engraving, але текст відсутній;
- замовлено sticker, але текст відсутній;

система робить так:
- не запускає PDF pipeline;
- не робить retry;
- не створює запис у `dead_letters`;
- якщо немає `_tib_design_link_1`, але є `preview` -> CRM статус не змінює;
- в інших deterministic missing-file кейсах ставить CRM статус `Без файлу` (`40`);
- відправляє `error` alert у Telegram processing і ops chat.

## 5.2 Deterministic source-unavailable path
Для таких кейсів:
- `_tib_design_link_1` у замовленні є;
- але download друкарського PDF з CDN/TeeInBlue повертає `403` або `404`.

Система робить так:
- стартує PDF pipeline;
- зупиняє order на першому deterministic download failure;
- не робить retry;
- не створює запис у `dead_letters`;
- не змінює CRM статус;
- не відправляє PDF у Telegram;
- відправляє `error` alert у Telegram processing і ops chat з деталями order та source URL.

## 5.3 Матриця сценаріїв "PDF не сформовано"
| Сценарій | Що робить система | CRM статус | Retry / DLQ | Alert |
|---|---|---|---|---|
| `webhook.status_id != materialsStatusId` або `order.status_id != materialsStatusId` | Intake job `skip`, PDF pipeline не стартує | Без змін | Ні | Ні (тільки `info` лог) |
| Немає `_tib_design_link_1` і **немає** preview | Зупинка до PDF pipeline | `missingFileStatusId` (`40`) | Ні | `error` в processing + ops |
| Немає `_tib_design_link_1`, але preview **є** | Зупинка до PDF pipeline | Без змін | Ні | `error` в processing + ops (`Не вдалося сформувати PDF`) |
| Немає тексту engraving/sticker | Зупинка до PDF pipeline | `missingFileStatusId` (`40`) | Ні | `error` в processing + ops |
| `_tib_design_link_1` є, але CDN/TeeInBlue повертає `403/404` | PDF pipeline зупиняється як deterministic `source unavailable` | Без змін | Ні | `error` в processing + ops (`Не вдалося сформувати PDF`) |
| Інші помилки PDF (`pdf_generation`) | Worker кидає `OrderProcessingError`, queue робить retry | На retry-етапі без змін; при DLQ -> `missingFileStatusId` (`40`) | Так | При DLQ: `critical` в ops (`Job moved to DLQ`) |

## 5.4 White cleanup + CMYK postcheck
Поточний TS pipeline використовує legacy-aggressive preset для детекції near-white, але default path робить тільки один основний white-pass:
- `whiteThreshold = 252`
- `whiteMaxSaturation = 0.03`
- `whiteLabDeltaEMax = 5`
- `whiteLabSoftness = 2.5`
- `whiteMinLightness = 98.0`
- `whiteFeatherPx = 2.0`
- `whiteCleanupPasses = 3`

Практично це означає:
- перший прохід виконується завжди;
- `white_recolor_final` не запускається регулярно;
- повторна заміна білого запускається тільки після фінального post-CMYK контролю, якщо residual near-white перевищує поріг;
- зайві повторні проходи не виконуються, що зменшує деградацію деталізації та кількість Ghostscript/PDF round-trips;
- бізнес-потік (QR/Spotify, Telegram delivery, CRM status flow) не змінюється.

У preflight використовується strict/aggressive residual near-white контроль:
- `residual_strict_white_pixels`
- `residual_aggressive_white_pixels`
- `residual_strict_low_alpha_white_pixels`
- `residual_aggressive_low_alpha_white_pixels`

Якщо фінальний postcheck бачить залишковий near-white вище порога, виконується один auto-retry pass.

Для `PDF_COLOR_SPACE=CMYK` додатково діє пост-CMYK контроль:
- фінальний файл обов'язково конвертується в CMYK;
- default path не запускає регулярний `white_recolor_final`; основний white-pass виконується один раз до CMYK;
- після CMYK конверсії запускається residual near-white postcheck;
- якщо postcheck не пройдено, виконується auto-retry з aggressive профілем (`profile=aggressive`) і повторна CMYK конверсія;
- production default `OFFWHITE_HEX=F7F6F2` підібраний після broad A/B validation на live orders `29846..29820`;
- палітра auto-retry для `OFFWHITE_HEX=F7F6F2`: `EFEEEA`, `EBEAE6` (використовується послідовно).

Швидка технічна перевірка color space фінального PDF:
- очікується наявність `/DeviceCMYK` у фінальному файлі;
- не очікується `/DeviceRGB` у постері після pipeline.

Валідація цієї зміни на live-order set зафіксована тут:
- [docs/CURRENT_PDF_PIPELINE.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/CURRENT_PDF_PIPELINE.md)
- [docs/WHITE_SMART_RETRY_VALIDATION_2026-04-18.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/WHITE_SMART_RETRY_VALIDATION_2026-04-18.md)
- [docs/WHITE_CMYK_POSTCHECK_VALIDATION_2026-04-20.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/WHITE_CMYK_POSTCHECK_VALIDATION_2026-04-20.md)
- [docs/PDF_PIPELINE_OPTIMIZATION_2026-04-26.md](/Users/monstermac/WebstormProjects/Custom_Gifts_bot/docs/PDF_PIPELINE_OPTIMIZATION_2026-04-26.md)

SKU-based DPI routing (замість auto-router):
- Усі матеріали замовлення обробляються з єдиним DPI, визначеним за SKU.
- Якщо будь-який poster-матеріал має SKU з `PDF_HIGH_DETAIL_SKUS_PATH` → `RASTERIZE_DPI_HIGH_DETAIL` (default 1200).
- Всі інші замовлення → `RASTERIZE_DPI` (default 800).
- Список high-detail SKU: `Star*` (StarTransp, StarFP) та `Map*` (MapSquareT, MapTrHeart) серії у форматах A5/A4.
- `PDF_HIGH_DETAIL_SKUS_PATH` є fail-fast конфігом: якщо файл відсутній, не читається, має malformed JSON або порожній список, сервіс не стартує. Це захищає від тихого fallback high-detail SKU на 800 DPI.

Ghostscript concurrency:
- `RASTERIZE_CONCURRENCY` обмежує не тільки генерацію матеріалів, а й service-level post-embed CMYK conversion, finalPreflight measure, aggressive enforce і повторну CMYK conversion.
- Причина попереднього `maxGhostscriptProcesses=3` при `ORDER_QUEUE_CONCURRENCY=2`: finalPreflight і QR/Spotify post-embed CMYK запускались після `generateMaterialFiles` без semaphore і могли накладатися на генерацію іншого order.
- Після виправлення всі ці операції беруть один shared rasterize semaphore у межах `PdfPipelineService`.

У Telegram caption PDF показується тільки `Час опрацювання: <Nс | Mхв Sс | Hг Mхв Sс>`.
DPI і метрики білого в caption не виводяться: `rasterizeDpi` і `finalPreflightCorrectedPixels` дивитися в лозі `pdf_pipeline_finished`.

Для CMYK артефактів на тонких краях доступний lossless режим:
- `PDF_CMYK_LOSSLESS=true`
- CMYK конверсія робиться з `FlateEncode` (color/gray) без downsample.

## 5.5 PDF Quality: DPI optimization (white cleanup & QR/Spotify rendering)
Pipeline забезпечує максимальну якість на всіх етапах за допомогою правильної DPI-конверсії:

**White cleanup DPI:**
- Основний white-pass працює на ефективному DPI замовлення (визначеному через SKU-routing).
- Повторний aggressive-pass не виконується регулярно; він запускається тільки після фінального postcheck, якщо residual near-white перевищує поріг.
- Тепер DPI фінального cleanup завжди відповідає DPI растеризації.

**QR код (звичайний QR):**
- Рендеруються на 600 DPI-еквіваленті цільового фізичного розміру замість дефолтного ~100px
- Формула: `qrSizePx = Math.ceil((widthMm / 25.4) * 600)`
- Приклади:
  - A5 QR (20mm): 100px → 472px
  - A4 QR (30mm): 100px → 709px
- Результат: усунення upscaling артефактів при вбудовуванні в PDF

**Spotify scannable SVG:**
- Рендеруються через `sharp.resize()` на тій же 600 DPI-еквіваленті цільового розміру
- Раніше Spotify код був downsampled з API 640px до потрібного розміру (наприклад, ~709px для A4), що створювало артефакти
- Тепер A4 Spotify коди більше не втрачають якість при resize

Практична імпліка:
- QR і Spotify коди виглядають чіткіше з урахуванням фізичного розміру в макеті
- Жодних видимих артефактів upscaling
- Фінальна білизна чиститься із однаковою якістю як весь решта pipeline
- RAM/CPU залежать від ефективного DPI замовлення: high-detail SKU на `1200` потребує більше, ніж стандартне `800`.
- final preflight для `CMYK` включає:
  - умовний strict-pass (лише коли є residual на першому контролі),
  - обов'язковий CMYK postcheck,
  - умовний aggressive retry тільки для файлів, де postcheck показав залишковий near-white.

## 6. Що вважати transient помилкою
- timeout CRM
- timeout Spotify/scannables
- `429` або `5xx` від Telegram
- тимчасова мережева помилка
- короткочасний збій зовнішнього URL preview/source

## 7. Ідемпотентність
Потрібні окремі idempotency ключі:
- `order webhook`
  - `order_id + status_id + status_changed_at`
- `telegram delivery`
  - `order_id + layout_plan_hash`
- `reaction update`
  - `chat_id + message_id + stage_bucket`
- `forwarding`
  - `order_id + stage + target_chat_id + target_thread_id`

## 8. Логування
Рівні:
- `info`
- `warn`
- `error`
- `fatal`

Обов'язкові події:
- webhook received
- webhook enqueued
- order fetched
- layout plan built
- pdf generation started/completed/failed
- telegram send started/completed/failed
- reaction processed
- crm status updated
- queue retry
- dlq entered
- alert sent

## 9. Alerts від бота
Бот має писати в технічний чат:
- `warning`
  - частковий збій, але процес іде далі
- `error`
  - замовлення не оброблено
- `critical`
  - черга зупинилась, PDF worker падає, CRM/Telegram недоступні, диск заповнений

Мінімальний формат alert:
- рівень
- модуль
- order id
- короткий опис
- retry count
- що робити оператору

## 10. Робота з PDF як головне вузьке місце
Стабільність PDF pipeline вища за швидкість.

Потрібно:
- concurrency limit для PDF jobs
- таймаути child process
- окремі temp directories на job
- cleanup у `finally`
- контроль розміру тимчасових файлів
- checksum або repeatability checks для результату
- логування кожного кроку pipeline

## 11. CPU / RAM практика
Для невеликого production:
- receiver можна тримати легким
- PDF worker має бути ізольований
- прод (перевірено 2026-12-03): `ORDER_QUEUE_CONCURRENCY=1`, `RASTERIZE_CONCURRENCY=1` на кожен `order-worker`, паралельність дає кількість воркерів
- `ORDER_QUEUE_CONCURRENCY=3` не використовувати як default: локальний тест показав гірший latency і вищий Ghostscript contention
- після серверного переносу повторити stress/live validation саме на серверному CPU/RAM

Якщо RAM `4 GB`:
- починати з `1` активного важкого PDF job

Якщо RAM `8 GB+`:
- можна тестувати `2` важких PDF job; піднімати вище тільки після вимірювань `timingFinalPreflightMs`, `finalPreflightCorrectedPixels`, RSS і кількості `gs` процесів

### 11.1 Memory limits і захист від swap

Ліміти ролей у `docker-compose.prod.yml` (план ресурсів 2026-12-03). Мета власника: cgbot не більше ~3 ГБ і 2 ядер у пік. З вирізанням зони гравіювання (2026-12-04) два замовлення 800 DPI одночасно дають ~1,5 ГБ разом з рештою сервісів, два 1200 DPI з гравіюванням ~2,6 ГБ. Ліміти мету не гарантують: якщо гравіювання йде у fallback на цілий аркуш (текст поза зоною, warn `pdf_content_rect_fallback`), замовлення 1200 DPI знову бере ~2,2 ГБ, два таких ~4,7 ГБ (нічого не забороняє їм іти одночасно); стеля лімітів ~6,9 ГБ. CPU обмежений лише у воркерів (2 x `cpus: 1.0`), `receiver`, `reaction-worker` і `postgres` без ліміту, але беруть мало.

| Сервіс | Репліки | CPU | Пам'ять | Swap | V8 heap | `DATABASE_POOL_MAX` |
| --- | ---: | --- | --- | --- | --- | ---: |
| `order-worker` | 2 (`--scale`) | `cpus: 1.0` | `mem_limit: 3000m` | 0 (`memswap_limit = mem_limit`) | 768 (`CMD` у Dockerfile) | 4 |
| `receiver` | 1 | без ліміту | `mem_limit: 256m` | до 256m | 160 (`command` у compose) | 8 |
| `reaction-worker` | 1 | без ліміту | `mem_limit: 256m` | до 256m | 160 (`command` у compose) | 3 |
| `postgres` | 1 | без ліміту | `mem_limit: 384m` | до 384m | | `max_connections=40` |

- Пули в сумі 2 x 4 + 8 + 3 = 19 з'єднань; решта до 40 це запас для `migrate` (бере `DATABASE_POOL_MAX` з `.env.production`) і ops-скриптів через `exec`.
- `receiver`, `reaction-worker` і `postgres` без `memswap_limit`: Docker тоді дозволяє swap ще на розмір `mem_limit`. Це буфер для ops-скриптів (`exec receiver npm run ...` і healthcheck рахуються в ліміт контейнера) і для бази, щоб замість OOM kill була повільніша робота. Локально 2026-12-03 `exec receiver npm run test:order:trigger` дав пік cgroup 108 MiB на щойно запущеному `receiver` (у спокої 42 MiB).
- Заміри перед планом (прод, 2026-12-03): `receiver` ~130 MB, `reaction-worker` ~93 MB, `postgres` ~64 MB.
- Ізольований прогін 6 живих замовлень на хості проду з лімітами воркера (2026-12-03, ще без вирізання зони гравіювання, таблиця в `docs/CURRENT_PDF_PIPELINE.md`, Raster Memory and CPU): пік 1200 DPI з гравіюванням 2227 MB (старий код гинув по OOM), 800 DPI з гравіюванням ~1,05 GB, лише постер 0,3–0,6 GB; CPU на замовлення -72%, 28–133 с на 800 DPI і 45–226 с на 1200 DPI при `cpus: 1.0`.
- Вирізання зони гравіювання на проді з 2026-12-04 (лише `order-worker`). Той самий ізольований прогін на хості проду, 8 живих замовлень (таблиця в `docs/CURRENT_PDF_PIPELINE.md`, Engraving Zone Cut): усі 14 файлів ідентичні попередньому коду, усі 5 гравіювань пішли через зону без fallback; пік 1200 DPI з гравіюванням 2,2 ГБ -> 1,13 ГБ (A4) і 0,61 ГБ (A5), 800 DPI з гравіюванням ~1,05 ГБ -> 0,56 ГБ (A4) і 0,32 ГБ (A5); CPU таких замовлень -14..29%, постери без змін. Перші живі замовлення з гравіюванням після деплою дійшли в Telegram без `pdf_content_rect_fallback`.
- `--max-old-space-size` для `order-worker` лишився 768: V8 heap там невеликий, пам'ять займають растри поза heap.

Чому ці числа:
- Растри живуть поза V8 heap (Buffer, Float32Array), тому `--max-old-space-size` їх не обмежує.
- Модель пам'яті з 2026-12-03 (див. `docs/CURRENT_PDF_PIPELINE.md`, розділ Raster Memory and CPU): одна сторінка за раз, приблизно 8 байтів на піксель (RGBA + Float32-маска) понад базу воркера.
- Найбільша сторінка замовлення: постер A4 на 1200 DPI ~1,1 ГБ. Гравіювання (аркуш A3) з 2026-12-04 тримає в пам'яті лише зону тексту з полем: ~40 МБ на 800 DPI, ~85 МБ на 1200 DPI. Цілий A3 (~1,0 ГБ на 800 DPI, ~2,2 ГБ на 1200 DPI) лише при fallback, коли щось намальовано поза зоною (розділ Engraving Zone Cut у `docs/CURRENT_PDF_PIPELINE.md`).
- Заміри 2026-12-03 (локальний Docker, Node 20, 17 живих замовлень): пік замовлення на 800 DPI ≤ ~1,1 ГБ (постер плюс гравіювання), на 1200 DPI із гравіюванням ~2,2 ГБ. До цієї зміни було ~2,1 і ~4,3 ГБ, тому замовлення 1200 DPI з гравіюванням гинули по OOM під 3000 МБ.
- Заміри 2026-12-04 (той самий стенд, вирізання зони гравіювання): пік замовлення з гравіюванням на 800 DPI ~0,6 ГБ (A4) і ~0,34 ГБ (A5), на 1200 DPI ~1,15 ГБ (A4) і ~0,62 ГБ (A5); 40596 під `--memory=3000m` 1149 МБ. CPU node+gs таких замовлень -11..25%, постери без змін. zlib level 1 для проміжних RGB-картинок знімає ще ~6% CPU з кожного замовлення (файли ті самі).
- 3000 МБ дає запас ~1,85 ГБ для 1200 DPI з гравіюванням і ~0,7 ГБ, якщо гравіювання пішло у fallback. Поки fallback можливий, ліміт нижче ~2,5 ГБ для воркера, який може отримати таке замовлення, не підходить.

Що відбувається при OOM:
- ядро вбиває `node` у контейнері (з `init: true` це не PID 1, тому `OOMKilled` у `docker inspect` може бути `false`); `restart: unless-stopped` піднімає контейнер за кілька секунд
- задача повертається у `queued` приблизно через 10 хв: живий воркер продовжує lease heartbeat-ом, тому lease спливає через `QUEUE_JOB_TIMEOUT_MS` після смерті процесу; далі її бере будь-який воркер
- після `ORDER_QUEUE_MAX_ATTEMPTS` (3) спроб, тобто приблизно через 30 хв, задача йде в DLQ з `QueueLeaseExpiredError`. `failure_kind` береться з попередньої спроби; якщо типізованих помилок не було (як у 40596, 40722, 40743), він порожній, і статус у CRM не змінюється, і замовлення треба обробити вручну або повторити (RUNBOOK 4.2.2). Як поводитися з повторами після смерті процесу, ще не вирішено

Рекомендації по хосту:
- `vm.swappiness=10` в `/etc/sysctl.conf` — ядро не лізе в swap поки є вільна RAM
- Swap залишати увімкненим як страховий буфер для інших контейнерів і OOM-спайків

## 12. Storage
Потрібно мати:
- temp directory
- generated files directory
- PostgreSQL storage для:
  - `telegram_message_map`
  - `order_workflow_state`
  - `idempotency_keys`
  - `dead_letters`

Поточний стан:
- queue зберігається в PostgreSQL (`queue_jobs`) з lease-based processing і recovery;
- recovery забезпечується повторними webhook з CRM + idempotency в PostgreSQL;
- після restart сервісу не втрачається операційний state, а прострочені `running` job повертаються через lease recovery.

## 13. Теоретичні проблеми і вузькі місця
- дубльовані webhook з CRM
- неузгоджені дані в CRM properties
- rate limit Telegram
- великі або биті PDF
- витоки temp files
- переповнення диска
- одночасна обробка кількох “важких” order
- повторні reaction webhook

## 14. Як це має працювати в проді
Базовий надійний варіант:
- один receiver process
- один order worker
- один pdf worker
- один reaction worker
- in-memory queue + persistent state у PostgreSQL
- окремий Telegram ops chat

## 15. Runbook мінімум
- Якщо впав CRM:
  - job retry
  - alert у технічний чат
  - `401 Unauthenticated` (ключ KeyCRM перевипущено): retry немає, замовлення йдуть у DLQ; ротація токена і повтор з DLQ за [RUNBOOK 4.2.2](RUNBOOK.md#422-ротація-keycrm_token-і-повтор-замовлень-з-dlq)
- Якщо впав Telegram:
  - retry
  - при вичерпанні retry -> DLQ + alert
  - помилка preview не має зупиняти відправку PDF (фіксується warning у логах)
- Якщо не згенерувався PDF:
  - alert
  - не відправляти неповний комплект
- Якщо queue backlog росте:
  - alert
  - тимчасово зменшити intake rate або підняти worker
- Якщо заповнився диск:
  - alert
  - cleanup temp/generated retention

## 15.1 Часткові бізнес-попередження, які не зупиняють замовлення
- QR запитано, але SKU поза whitelist або не вистачає `SKU/format`:
  - poster генерується без QR;
  - у Telegram caption додається `🚨`-попередження, що QR не згенеровано і не вбудовано.
- QR URL невалідний:
  - `QR +` зберігається;
  - poster генерується без QR;
  - у Telegram caption додається `🚨`-попередження;
  - сире `Посилання QR` не показується.
- engraving/sticker без тексту:
  - order не йде далі в PDF pipeline;
  - CRM статус переходить у `Без файлу` (`40`);
  - у processing/ops chat приходить error alert;
  - запису в `dead_letters` немає.
- Shortener недоступний:
  - QR вбудовується з оригінальним посиланням;
  - у примітках має бути warning про fallback.
- Невалідний preview URL:
  - preview не додається;
  - PDF-файли все одно надсилаються;
  - у примітках зберігається `⚠️`-warning.
- Неприв'язаний add-on:
  - комплект не валиться автоматично;
  - у примітках зберігається `⚠️`-warning на ручну перевірку.
- Preview не доставлено:
  - PDF-файли все одно надсилаються;
  - у примітках зберігається `⚠️ Preview warning: ...`.

## 15.2 Hard-fail правила
- Якщо відсутній реальний design/source file для postera:
  - preview не використовується як друкарський source;
  - order не йде в PDF pipeline;
  - CRM статус переходить у `Без файлу`.
- Якщо design/source URL є, але CDN/TeeInBlue віддає `403/404`:
  - order не йде в retry / DLQ;
  - CRM статус не змінюється;
  - у Telegram йде alert `Не вдалося сформувати PDF`.

## 16. Документація і підтримка
Проєкт має жити довго, тому для кожного production-інциденту треба:
- оновлювати runbook
- оновлювати правила alerting
- оновлювати docs по конфігу
- документувати нетипові SKU і special-cases
