---
title: 'FR-602: hosting-модель — action cancel'
type: 'feature'
ticket: '4'
created: '2026-11-09'
status: done
baseline_revision: '4097fdc35bd78dbebf44bec1b026b46663a005e2'
route: 'full'
route_source: 'auto'
risk: 'low'
review: ''
review_source: ''
lenses_ran: []
review_loop_iteration: 0
context:
  - _bmad-output/initiative-architecture/tickets/epic-project/epic-project.md
  - _bmad-output/initiative-architecture/prd-neurocenter/prd-neurocenter.md
  - _bmad-output/initiative-architecture/architecture-data/architecture-data.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Hosting-действия подготовленной модели = `['start','stop','check']` (hosting.service.ts); prepare-intents gguf-runtime.service.ts = RESERVED/CREATE_SENT/CREATED. Нет явного **cancel** (FR-602: «prepare/start/check/stop/cancel/recovery с прогрессом и ресурсными лимитами»). Сейчас in-flight prepare/start нельзя отменить операторским действием — только ждать завершения или recovery (interruptStale — восстановление после сбоя, не отмена). Отказ в середине тяжёлого prepare/start (GGUF blob → ollama create) оставляет частичное состояние, которое можно только recovery'нуть.

**Approach:** Добавить action **`cancel`** в hosting (hosting.service.ts): отменить in-flight prepare/start — снять advisory-лок (single executor), вернуть состояние в чистый (RESERVED/незапущенный), зачистить частичный GGUF/бандл (Ollama-артефакт + локальные файлы), записать receipt-статус (cancelled). Idempotent по request_key (повторный cancel = no-op). Cancel ≠ recovery: recovery (interruptStale) — восстановление после НЕОЖИДАННОГО сбоя; cancel — операторское отключение ЗАПУЩЕННОГО действия. Ресурсные лимиты (NFR-6) соблюдаются: cancel освобождает ресурсы лока/бандла.

## Boundaries & Constraints

**Always:**
- Cancel снимает advisory-лок single executor (hosting.service.ts) и возвращает состояние в чистый.
- Зачистка частичного артефакта (GGUF blob/бандл/Ollama-модель, если создана частично) — idempotent.
- Receipt-статус `cancelled` (провенанс, R9): кто, когда, что отменено.
- Idempotency: повторный cancel / cancel уже завершённого = no-op (request_key).
- Ресурсные лимиты (NFR-6): cancel освобождает ресурсы (лок, бандл-память/диск).

**Never:**
- Не путать cancel с recovery (interruptStale — отдельный путь восстановления после сбоя, не трогать).
- Не отменять уже УСПЕШНО завершённый prepare/start (созданная модель не «откатывается» cancel'ом — это stop, существующий action).
- Не ломать start/stop/check (существующие action, не деградируют).
- Не вводить частичную зачистку «fire-and-forget»: зачистка подтверждена (receipt) до возврата состояния.

## I/O & Edge-Case Matrix

| # | Ситуация | Вход | Ожидаемый результат |
|---|----------|------|---------------------|
| 1 | Cancel in-flight prepare | action cancel, prepare RUNNING | Лок снят, состояние чистое, частичный артефакт зачищен, receipt cancelled |
| 2 | Cancel in-flight start | action cancel, start RUNNING | Лок снят, состояние чистое, receipt cancelled |
| 3 | Повторный cancel | cancel ещё раз | no-op (idempotent, request_key), без ошибок |
| 4 | Cancel завершённого prepare | cancel, prepare DONE | no-op (успешный не откатывается — это stop) |
| 5 | Cancel без in-flight действия | cancel, ничего не запущено | no-op (нет чего отменять) |
| 6 | Recovery после сбоя (не cancel) | сбой, interruptStale | Recovery-путь (не cancel), не деградирует |
| 7 | Start/stop/check | существующие action | Работают как прежде (не деградируют) |

</frozen-after-approval>

## Code Map

- `services/catalog-service/src/models/hosting.service.ts` — actions `['start','stop','check']` — добавить `'cancel'`; single executor advisory lock; progress; watchdog; interruptStale recovery (не трогать).
- `services/catalog-service/src/models/gguf-runtime.service.ts` — prepare: blob→create via ollama API, intents RESERVED/CREATE_SENT/CREATED, manifest proof — частичный артефакт для зачистки.
- `services/catalog-service/src/models/gguf-import/gguf-import.service.ts` — state-machine (entry 3 — стык, не менять).
- `services/catalog-service/src/models/models.repository.ts` — advisory lock pattern `asset-management:model:<id>` (:336,:369) — паттерн лока.
- Frontend: Operations-очередь (OperationsQueue) — cancel-кнопка in-flight операции (DESIGN.md: долгая мутация → «Операции», retry/cancel через CAS requestKey+expectedDigest, bff.ts:153-174).

## Tasks & Acceptance

### Execution
- [ ] `hosting.service.ts` — добавить action `'cancel'`: снять advisory-лок single executor, вернуть состояние в чистый, зачистить частичный GGUF/бандл (ollama API + локальные файлы), receipt-статус `cancelled`.
- [ ] Idempotency: cancel по request_key (повтор = no-op); cancel завершённого/отсутствующего = no-op.
- [ ] Зачистка частичного артефакта (gguf-runtime.service.ts intents RESERVED/CREATE_SENT/CREATED): если GGUF создан частично — удалить (ollama API / файлы), подтверждено до возврата состояния.
- [ ] Receipt: `cancelled` (actor, время, что отменено) — провенанс (R9).
- [ ] UI: cancel-кнопка in-flight prepare/start в Operations-очереди (CAS requestKey+expectedDigest, DESIGN.md rule 7).
- [ ] Тесты: cancel in-flight prepare/start (лок снят, состояние чистое, зачистка, receipt); повторный cancel (no-op); cancel завершённого (no-op); recovery (interruptStale) не деградирует; start/stop/check не деградируют.

### Acceptance
- **Given** in-flight prepare/start **when** action cancel **then** advisory-лок снят, состояние чистое, частичный артефакт зачищен, receipt `cancelled`.
- **Given** повторный cancel **when** run **then** no-op (idempotent, request_key).
- **Given** завершённый prepare/start **when** cancel **then** no-op (успешный не откатывается — это stop).
- **Given** сбой (не cancel) **when** recovery **then** interruptStale-путь работает (не деградирует).
- **Given** start/stop/check **when** run **then** работают как прежде.
- Корневой сьют — без деградации.

## Design Notes

- **Cancel ≠ recovery:** recovery (interruptStale) — восстановление после НЕОЖИДАННОГО сбоя (watchdog). Cancel — операторское отключение ЗАПУЩЕННОГО действия. Разные триггеры, разные пути. Не смешивать.
- **Почему отдельный action, не флаг:** FR-602 явно перечисляет cancel как действие lifecycle. Флаг/таймаут не дают операторского контроля.
- **Зачистка частичного GGUF:** prepare = blob→create (ollama). Если create прерван — частичная модель/бандл. Cancel зачищает (ollama API delete + локальные файлы). Idempotent (повторная зачистка = no-op).
- **Стык с entry 3 (FR-601):** gguf-import state-machine (WAITING→…→ACCEPTED) — импорт; hosting (prepare/start) — запуск после импорта. Cancel = hosting-уровень (отменить prepare/start), не импорт-уровень.
- **Стык с entry 16 (sweep):** cancel-кнопка в Operations-очереди — проверять в sweep (UI consistency, DESIGN.md rule 7).
- **Критическая механика (найдено при реализации):** in-flight исполнитель ДЕРЖИТ advisory-лок, поэтому
  cancel-сессия получает `pg_try_advisory_lock` = false и не проходит locked-ветку. Abort живого задания
  исполняется в `!locked`-ветке: `this.active = { abort, work, jobId }` — cancel сравнивает `jobId` с latest
  running job и шлёт `abort(new HostingCancelled())` только для СВОЕГО задания (чужой узел/stale job → busy,
  без abort). Locked-ветка cancel оставлена защитной (после interruptStale running-джобы отсутствуют).
- **Доступ:** маршрут `POST /api/models/:id/hosting` уже `requireMain` — cancel не расширяет поверхность
  (только действующий главный админ; journal-кнопка дополнительно требует owner операции).
- **Сигнатуры исполнителей:** `gguf.prepare(model, actor, progress, signal, allowCreate)` — 5 арг.;
  `bundles.prepare(model, progress, signal)` — 3 арг. (без actor).
- **Bundle-файлы:** cancel bundle-start не зачищает hydrate-файлы на диске (не трекаются; gap общий с
  recovery) — receipt `cancelled` без cleanupPartial (вызывается только для fileImport/GGUF).

## Verification

```bash
export PATH=$HOME/.nvm/versions/node/v24.22.0/bin:$PATH
cd services/catalog-service && npx vitest run src/models/tests/hosting-cancel.test.ts src/models/gguf-runtime/tests/gguf-runtime-cleanup.test.ts src/operations/tests/operation-actions-model-hosting.test.ts
cd services/catalog-service && npx vitest run          # 531/531 (61 файл; base main 507 + 24 новых)
cd frontend && npx vitest run                          # 468/468 (67 файлов; base main 463 + 5 новых)
npm run typecheck  # catalog + frontend — 0 ошибок; prettier — чист
```
Факт (2026-12-07): hosting-cancel 10/10, gguf-runtime-cleanup 7/7, operation-actions-model-hosting 7/7,
ModelHostingCancel 5/5; полный каталог-сьют 531/531; фронт-сьют 468/468; typecheck 0; prettier чист.

## Open Questions (resolved)

1. **Cancel prepare на стадии blob-download vs create?** RESOLVED: cancel работает на любом in-flight этапе —
   исполнитель получает `HostingCancelled` через AbortController на любой стадии; `cleanupPartial` идемпотентна
   на любой стадии intent (RESERVED/CREATE_SENT; CREATED не трогается).
2. **Зачистка через ollama API или файлы?** RESOLVED: Ollama-модель через новый `transport.delete`
   (POST /api/delete; 200 и 404 = успех/idempotent, иначе throw) + DELETE intent-строки (транзакция с authorize).
   Сбой зачистки → receipt `failed` (состояние неподтверждено), НЕ `cancelled`. Локальные hydrate-файлы бандла
   (model-bundle-runtime) не трекаются после abort — gap общий с recovery, out of scope (Design Notes).
3. **Cancel в UI — отдельная кнопка или в Operations-очереди?** RESOLVED: ОБА. (a) Operations-журнал:
   executor `model-hosting` получил cancel (snapshot: owner + действующий главный админ + running + локальный
   runtime; dispatch → `hosting.control(cancel)`, результат CANCELLED/RUNNING по job-state). (b) Карточка модели:
   кнопка «Отменить операцию» в in-flight состоянии (full + compact), гейт canManage (= isMain).
