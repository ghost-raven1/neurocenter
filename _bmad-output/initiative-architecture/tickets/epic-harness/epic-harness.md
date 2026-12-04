---
type: epic
title: "Гарнес и стабильность производственной приёмки"
parent: initiative-architecture
covers: [R1, R10]
sources: [_bmad-output/initiative-architecture/prd-neurocenter/prd-neurocenter.md]
companions: [docs/system-improvements-plan-2026-12-04.md, _bmad-output/initiative-architecture/architecture-operational/architecture-operational.md, _bmad-output/initiative-architecture/architecture-runtime-trust/architecture-runtime-trust.md]
after: [epic-release-baseline]
refined: false
risk: medium
---

# Гарнес и стабильность производственной приёмки

## Description

E2E/приёмочный гарнес должен быть **портируемым и детерминированным**, а не
только проходить на машине, где его писали. Релизный кандидат (REL-01 1.13) уже
достиг GO (299 проверок), но для этого потребовались исправления самого гарнеса
(fixture, driver) — это правильно, но повторяющаяся боль (не-идемпотентный fixture,
reconcile race, захардкоженная платформа, не стабилизированный набор пред-существующих
красных) стоила времени на каждой приёмке и пере-прогоне. Эпик консолидирует эти
исправления и добавляет гард-структуру, чтобы следующая приёмка (RES-01/TRUST-01/
P0-сегменты) не платила ту же цену.

Сигнал для эпика: PRD C1 (закрытый пилот = GO на замороженном кандидате) требует
**доказуемо воспроизводимой** приёмки; не-идемпотентный fixture и host-workaround по
умолчанию делают GO/NO-GO неоднозначным.

## Outcome

Для команды: приёмочный прогон детерминирован и ре-запускаем на живом стеке без
ложных NO-GO; host-workarounds по умолчанию выключены и помечены как «загрязняющие»
вердикт; пред-существующие красные изолированы и не атрибутируются новым изменениям;
платформенный выбор моста и каноническая сборка привязаны к единственному источнику
(`current.json`), а не к «новейшему каталогу».

## Done when

1. Fixture `production-bridge.fixture.mjs` идемпотентен на ре-прогоне: ассерт счётчика
   устройств переведён на дельту/минимум, а не на абсолютное `=== 1` (план 2026-12-04 пункт 1).
2. Reconcile-гонка закрыта навсегда: `await` на всех `query()` + регресс-тест, не
   допускающий un-awaited `run(` на query-пути (пункт 2).
3. Платформа в fixture по умолчанию — производная от хоста (`linux-x64`), `--platform=`
   только для кросс-целевой проверки (пункт 3).
4. Хост-воркараунды (`D-F4-GATE`, `S-MODEL-CAPDROP`) по умолчанию выключены
   (`NEUROCENTER_E2E_HOST_WORKAROUNDS=1`); прогон с флагом помечается как
   workaround-tainted и не принимается как чистый GO (предупреждение или блок, план пункт 4).
5. Каноническая сборка bridge-runtime выбирается только через `current.json`, её sha256
   совпадает с записью supply-манифеста; добавлен гард/тест (пункт 5).
6. Регистрация tooling-теста — единый источник (`check-tooling-tests.json`), а не
   копия `expectedFiles`; рассинхронизация 3 мест падает линтом (пункт 6).
7. Пред-существующие красные (`feature-flags-infra`, `lint:root`, `format:check`,
   `backup-lock`) зафиксированы в базовом снапшоте и не атрибутируются новым
   изменениям (пункт 7).

## Boundaries

- Не меняем и не переоткрываем вердикт REL-01 (GO достигнут, кандидат экзонерованный).
- Не допускаем приёмку на «нечистом» хосте по умолчанию: портируемость — цель,
  воркараунды остаются за явным флагом.
- Не трогаем data/DR/операционные эпики — это чистый гарнес/инструментальный слой.
- Пункты Tier 3 (стандартизация verify-раннера, мемлог-индекс, docker-DNS/CA/registry)
  — опциональные, маркируются как структурные, по согласованию выносятся отдельными
  сторис `improv-`.

## References

- plan — docs/system-improvements-plan-2026-12-04.md (источник — конкретные дефекты REL-01/RES-01/TRUST-01)
- architecture — _bmad-output/initiative-architecture/architecture-operational/architecture-operational.md (производственный порядок)
- architecture — _bmad-output/initiative-architecture/architecture-runtime-trust/architecture-runtime-trust.md (AD-12/AD-13: ceiling/контрактная версия)
- prd — _bmad-output/initiative-architecture/prd-neurocenter/prd-neurocenter.md (C1 P0-приёмки, NFR-2)

## Notes

- Основан на фактических исправлениях, уже внесённых в гарнес при приёмке REL-01
  (закоммичены отдельно на `nc-rel01-harness-landing`); эпик их консолидирует и добавляет
  регрессионную/гард-структуру.
- Waits on epic-release-baseline because: гарнес относится к приёмочному пути кандидата
  релиза (1.13), базис которого уже в release-baseline.
