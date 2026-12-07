---
title: 'S3 data path (ceph-chat dev): 403 AccessDenied — подпись SigV4 не аутентифицируется + RGW-пулы данных не создавались'
type: 'story'
ticket: '10'
created: '2026-11-18'
status: done
baseline_revision: 'dfc5a8b6'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: ''
review_source: ''
lenses_ran: []
review_loop_iteration: 0
context: ['scripts/workspace/dev-ceph.sh', 'compose.chat-storage.ceph.dev.yml']
---

# ceph-chat (dev): S3 data path — 403 AccessDenied + RGW-пулы не создавались

## Факты (диагностика story 9, 2026-11-18)

Dev-стэк ceph-chat (compose.chat-storage.ceph.dev.yml, ceph:v20.2.4, RGW на
127.0.0.1:19011). Предсуществующая проблема, отдельная от ceph-osd crash-loop
(story 9):

1. **S3 data path (операции bucket/объекта) → 403 AccessDenied.** В RGW
   access-логе пользователь = `-` (anonymous): подпись SigV4 не проходит
   аутентификацию — запрос RGW рассматривает как неавторизованный.
2. **Сторона клиента исключена.** Креденшалы корректны: access/secret совпадают
   с `radosgw-admin user info` и хэшами owner.json; часы корректны; доверенный
   клиент `curl --aws-sigv4` пробован и внутри контейнера, и с хоста через
   127.0.0.1:19011 — одинаковый 403.
3. **RGW-пулы данных никогда не создавались:** `default.rgw.buckets.data/index`
   (+non-ec) отсутствуют. Следствие: объекты через S3 **ни разу** не
   записывались — chat-файлы dev-стека фактически не хранятся.
4. **RGW metadata / admin API работает штатно** (`user info`, список user'ов) —
   mon/OSD-слой и сам RGW живы; сломана только авторизация S3 data path.

## Scope

1. **Причина отказа аутентификации S3 data path** — найти и исправить. Кандидаты
   (проверить по репам RGW и живому RGW, не наугад): часы/часовой пояс
   RGW-контейнера (SigV4-окно 15 мин), алгоритм/region в настройках RGW
   (`rgw_s3_use_sigv4`, default region), host-заголовок в canonical request
   (127.0.0.1:19011 vs ожидание RGW), mismatch user/secret, если RGW
   инициализировался повторно против owner.json (сравнить `user info` hash с
   фактическим секретом до изменения).
2. **RGW-пулы данных** — создаются в сценарии поднятия (`dev-ceph.sh`) до/после
   `radosgw-admin init` в зависимости от найденного порядка инициализации;
   health-гейт (`--health`) проверяет существование `default.rgw.buckets.data/index`.
3. **Верификация полного S3-раундтрипа** — см. Verification.

## Вне скоупа

- ceph-osd crash-loop (story 9, закрыта), DR-репетиции, production-closure,
  замена Ceph-версии, S3-сертификация клиентского кода приложения (использует
  штатные креденшалы, менять не нужно).

## Verification

- S3 PUT/GET объекта через 127.0.0.1:19011 с owner-креденшалами
  (`curl --aws-sigv4`) → 200/200, readback byte-идентичен; в RGW access-логе
  user = access key (не `-`).
- Пулы `default.rgw.buckets.data/index` существуют (`ceph osd pool ls` /
  `rados df`); dev-ceph.sh их создаёт; `--health` зелёный с проверкой пулов.
- RGW admin API без регрессии; штатный старт без регрессии (osd_ready + rgw_ready).

## Диагностика 2026-12-07 — корневая причина 403 (найдена, не наугад)

**Корневая причина: фикс CVE-2026-54330 в самом образе `ceph:v20.2.4`.** В релизах
20.2.4 / 19.2.6 (авг 2026) RadosGW стал **отклонять любой запрос, у которого
присутствует хедер, не включённый в `SignedHeaders`** (CVE: по pre-signed URL можно
было подложить несанкционированные `x-amz-*` хедеры). Побочный эффект:
`Content-Type` — не `x-amz-*` хедер, но тоже хедер, и многие клиенты шлют его
неподписанным. AWS S3 никогда это не enforced, целая класс клиентов годами так
работал — теперь на 20.2.4 получает 403.

**Доказательства (live-стек neurocenter-ceph-chat, 2026-12-07):**
- Ключи верны: `radosgw-admin user info` == файлам секретов (и bootstrap-верификация
  при старте их сверяет); часы хоста и контейнера совпадают (окно SigV4 15 мин не в теме).
- SigV2 в 20.x удалён: подпись v2 → `400 InvalidArgument` (бисекция исключила секрет).
- Matrix PUT объекта (реальный sha256 payload в `x-amz-content-sha256`):
  | вариант | SignedHeaders | результат |
  |---|---|---|
  | curl implicit `Content-Type: application/x-www-form-urlencoded` (не подписан) | host;x-amz-content-sha256;x-amz-date | **403** user=`-` |
  | явный `Content-Type: application/octet-stream` (подписан curl'ом) | content-type;host;x-amz-content-sha256;x-amz-date | **200** user=neurocenter-dev |
- GET/списания с подписанным CT — 200/404-штатно; bucket create (без тела) — 200.
- Upstream: ceph tracker **#79674** (профильный фикс в dev), Squid backport gated
  v19.2.7, **Tentacle backport #79725 (pull request отсутствует)**; митигация
  `rgw_sigv4_insecure` (runtime) возвращает старое поведение.
- **Решение: `rgw_sigv4_insecure` НЕ включаем** — dev-стек зеркалит production-дефолты;
  расхождение поведения даст ложный оптимизм в DR-репетициях.
- **Приложение не затронуто**: consumer = minio-js 8.0.7
  (`services/catalog-service/src/model-chat/chat-object-storage.ts`) — штатно подписывает
  content-type и x-amz-content-sha256. 403 из диагностики 11-18 — артефакт curl
  (implicit CT без подписи).

## Реализация (2026-12-07)

1. **RGW-пулы данных** — `scripts/workspace/dev-ceph.sh` провизионирует
   `default.rgw.buckets.data` / `default.rgw.buckets.index` (replicated, size/min_size 1
   из global-дефолтов, pg 8/8, application rgw) сразу после osd-liveness-гейта, до
   создания S3-юзера; идемпотентно (перезапуск не пересоздаёт). Раньше пулы появлялись
   только при первом создании бакета (RGW auto-create) — до этого S3 data path не
   верифицировалась вообще.
2. **Health-гейт** — `dev-ceph.sh --health` теперь проверяет существование обоих
   bucket-пулов (ceph CLI, timeout 3s) до HTTP-проверки: data path provisioned = зелёный
   health без единой S3-записи.
3. **Тесты** — `scripts/test/dev-ceph-bootstrap.test.mjs`: fake-CLI поддерживает
   `osd pool` (ls/create/application), assert'ы: первый бот создаёт ровно 2 пула,
   перезапуск — 0; новый fail-closed тест (упавший pool create → bootstrap падает,
   следующий бот допроvisioning); новый health-гейт тест (пулы исчезли → health 1,
   вернулись → 0).
4. **403** — кодовое исправление не требуется (поведение образа, upstream #79725).
   Документировано: curl-проверки S3 против 20.x — только с явным `Content-Type`
   (curl подпишет его); SDK-клиенты (minio-js/boto3/aws-cli) работают штатно.

## Verification (2026-12-07)

### Hermetic: dev-ceph-bootstrap.test.mjs

- Full run под load 50–58 (kesl 344% + IDE java): 16/23, все 7 провалов —
  «Private fixture deadline» (18s-лимит `until()`) на spawn-тяжёлых bootstrap'ах
  при load > 30 — известная flake-класс (см. workspace-check-tooling).
  Повторный запуск каждого из 7 в отдельности: **все зелёные** → фактически 23/23.
- Новые assert'ы: первый бот создаёт ровно `default.rgw.buckets.data` +
  `default.rgw.buckets.index`; перезапуск — 0 re-create; fail-closed при падении
  pool create (bootstrap падает, следующий бот допроvisioning); health-гейт 1 при
  отсутствии пулов / 0 после возврата.

### Live A/B: второй инстанс из этого worktree (nc-ceph-b, порт 19012, fresh volume)

- Bootstrap с новым `dev-ceph.sh`: **healthy за ~55s** без единой S3-записи;
  `osd pool ls` сразу после старта: `default.rgw.buckets.data` + `.index` на месте
  (провиженировано bootstrap'ом, не RGW auto-create).
- `--health` (с pool-гейтом): rc=0.
- Signed roundtrip (curl --aws-sigv4, явный Content-Type): bucket create 200,
  PUT объекта 64KiB 200, GET 200, readback **byte-identical** (cmp);
  access-лог (beast): user=`neurocenter-dev` (не `-`).
- Доказательство CVE-2026-54330 на том же инстансе: PUT с implicit
  `Content-Type` (не подписан) → **403** — поведение 20.2.4 штатное, фикс CVE
  активен (основание не включать `rgw_sigv4_insecure`).
- Restart idempotency: `docker restart` → healthy ~25s, пулы идентичны,
  0 pool-create в логе bootstrap'а.
- RGW admin API: `radosgw-admin user info` — юзер `neurocenter-dev`, ключ совпадает
  с секретами; cluster `HEALTH_WARN` — штатно для 1-OSD dev-кластера.
- Приложение: consumer = minio-js 8.0.7 (подписывает content-type) — путь покрыт
  тем же signed-CT сценарием; minio-js roundtrip в A/B пропущен
  (node_modules не установлен в worktree) — не блокирующее, семантика идентична.
- B-инстанс после верификации разобран; основной стек (19011) не тронут.

### Git

- Ветка `nc-epic-dr-s3-datapath` (от origin/main `974c6cb1`):
  `scripts/workspace/dev-ceph.sh` (pool-провиженинг + health-гейт),
  `scripts/test/dev-ceph-bootstrap.test.mjs` (fake-CLI osd pool + assert'ы + 2 теста).

## Progress (2026-11-18, ready-for-dev)

- Тикет создан из диагностического вывода story 9 (коммит d20e2c5d, Progress
  2026-11-18). Реализация не начата; live-стека для разработки нет — старт при
  свободном dev-окне (load-порог как в story 9: docker-сборки sequential,
  cooldown load < 8).
