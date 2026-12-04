# System improvements plan — stability / maintainability / usability

Date: 2026-12-04
Status: proposal (for operator triage; not yet an epic)
Scope: cross-cutting improvements to the E2E/harness layer, dev tooling, and the
operational story of Neurocenter (REL-01→P0 acceptance path). Drawn from concrete
defects observed during REL-01 (1.13), RES-01, and TRUST-01 (2.14) acceptance work.

---

## Why this exists

The REL-01 acceptance needed several **harness/environment** fixes that were **not**
candidate defects. That is correct and desirable — the harness must be portable.
But it exposed recurring friction that costs real time on every acceptance and re-run.
This plan groups that friction into actionable, prioritized improvements. It is
intentionally **not** the release-critical work — it is the "make the system easier to
hold" track, run in parallel with the epics.

Each item carries: what breaks, root cause, concrete fix, effort, and where it lands.
Items are ordered by (value × frequency) ÷ cost.

---

## Tier 1 — Quick, high-frequency, low-risk

### 1. Make the E2E fixture re-run idempotent
- **What breaks:** `production-bridge.fixture.mjs` hardcodes
  `(await request('/api/devices')).data.length === 1` (lines 76, 162). A resume run
  (`--phase F4,F5,F6`) against a persistent stack sees `bridge_devices` growing to 2
  → `2 !== 1` produces a **false NO-GO** even though every phase passes.
- **Root cause:** fixture asserts an absolute device count instead of a relative/expected
  delta, so it is not re-runnable on a stateful stack.
- **Fix:** assert a **minimum** count (≥ 1) or, better, snapshot the count at start and
  assert it only grew. Keep the fresh-stack authority for GO, but stop the resume path
  from being a trap.
- **Effort:** S. Lands in `scripts/test/production-bridge.fixture.mjs`.

### 2. Fix the reconcile async-query race (already fixed once — add a guard/test)
- **What breaks:** driver passed `query = client.run([...])` without `await`; the
  satisfy `UPDATE bridge_jobs SET lease_until=now()-1s` raced the reconcile, producing
  an intermittent `'running'` assertion failure.
- **Root cause:** async `query` resolved after the assertion read stale state.
- **Fix (done):** added `await` to all 3 `query()` calls. Add a regression test that
  asserts the fix stays (e.g. lint for un-awaited `run(` on the query path).
- **Effort:** S. Lands in `scripts/test/release-candidate-e2e.test.mjs` + a test.

### 3. Remove `platform` override coupling from the fixture default
- **What breaks:** fixture defaulted `platform` to `darwin-arm64`; the host is
  `linux-x64`, so re-runs without an explicit platform mis-targeted and 404'd the
  bridge archive.
- **Fixed:** platform now defaults to host platform (`process.platform + arch`) and is
  an explicit CLI param. **Keep the default host-derived** and document that `--platform=`
  is only for cross-target verification.
- **Effort:** S. Docs only after current fix.

### 4. Ship the host-workarounds gate as a documented default-OFF contract
- **What breaks:** two security/behavior-degrading host workarounds (load-gate skip
  `D-F4-GATE`, `cap_drop` removal `S-MODEL-CAPDROP`) used to run unconditionally,
  which makes any acceptance non-representative of a clean production host.
- **Fixed:** gated behind `NEUROCENTER_E2E_HOST_WORKAROUNDS=1` (default OFF). Documented
  in the runbook.
- **Action:** keep default OFF; add a check that warns loudly if a GO/NO-GO is produced
  with it ON (so a workaround-tainted verdict can't be mistaken for clean evidence).
- **Effort:** S. Lands in runbook + driver.

---

## Tier 2 — Guidance, moderate value

### 5. Surface the canonical bridge runtime selection
- **What breaks:** bridge runtime 0.9.28 tarballs are **repackaged non-deterministically**
  (two generation dirs, same buildId/sourceCommit, **different byte size and sha256**).
  The canonical build must be chosen via `.run/dev-bridge/runtime/current.json`, not the
  newest directory.
- **Fix:** add an invariant/guard that the runtime selection is always via
  `current.json` and that the picked sha256 is the one recorded in the supply manifest.
  Add a test that builds twice and asserts identical sha256, OR documents why not.
- **Effort:** M. Lands in `scripts/supply/*` + `assemble-bridge-supply.mjs`.

### 6. Fix the 3-place tooling-test registration friction
- **What breaks:** registering a tooling test is a **3-place change**:
  `scripts/workspace/check-tooling-tests.json` (byte-exact sorted), the
  `check-plan.mjs` cap, and the hardcoded `expectedFiles` array in
  `scripts/test/workspace-check-tooling.test.mjs`. Missing the third → ENOENT.
- **Fix:** derive `expectedFiles` from `check-tooling-tests.json` (single source of truth)
  instead of a hand-maintained copy; or add a lint that fails if the 3 are out of sync.
- **Effort:** M.

### 7. Baseline pre-existing red as a recorded, non-chasing set
- **What breaks:** base `main` already has red: `feature-flags-infra.test.mjs` (volumeKeys
  8 vs 10), `lint:root` ~120 errors in 32 files, `format:check` 32+32 files,
  `backup-lock.test.ts` TTL flake. Time is spent re-attributing these to new changes.
- **Fix:** capture a `scripts/test/base-red.md` (or a baseline snapshot artifact) listing
  each known pre-existing failure + why not chased, so a green/red diff is unambiguous.
- **Effort:** S. High value for reviewer triage.

---

## Tier 3 — Structural, larger

### 8. Standardize the verification runner
- **What breaks:** verification uses ad-hoc `~/.nvm/.../node` path, scattered service
  test commands, and a long memoized runbook. Every service verify is hand-driven.
- **Fix:** a single deterministic `verify` entry (`scripts/test/run-verify.mjs`) that runs
  the correct node, all suites, and emits a machine-readable report the reviewer can diff.
  Reduces the "which services to run for this epic" guesswork.
- **Effort:** M/L. High value for maintainability and reviewer trust.

### 9. Tame the `.memlog.md` growth
- **What breaks:** `.memlog.md` is ~180KB and append-only; the authoritative state of an
  epic is only findable at the top of the file. Plan-file frontmatter status goes stale
  (memlog is the real source of truth).
- **Fix:** add a structured status index (epic → stories → status → commit) generated into
  a separate machine-readable file; keep memlog as the narrative but stop treating it as
  the queryable store.
- **Effort:** M.

### 10. Isolate dev-container DNS / CA / registry pain
- **What breaks:** docker builds hang (IPv6 default-route absent, DNS returns IPv6
  Cloudflare, Happy-Eyeballs times out); CA mismatch between host and container MITM layers;
  npm registry auth (E401 without `NPM_REGISTRY_AUTH_B64`); build-context IO contention
  (1.07GB from the same worktree).
- **Fix:** bake the known-good defaults into the build (ipv4first, host CA bundle
  `ca-dev-bundle.pem`, registry env) so a dev-build is deterministic, and document the
  `--host-variant A|B` model from REL-01 as the canonical answer.
- **Effort:** L. Big stability win for local dev.

---

## What is NOT in scope (intentionally)
- Re-litigating candidate verdicts — REL-01 reached GO (299 checks) and the candidate was
  exonerated for the 404 / platform / reconcile issues.
- Any change that would make the harness accept a non-clean host by default. Portability is
  the goal: workarounds stay behind an explicit flag.

## Proposed sequencing
1. Tier 1 (S) — do as `SYS-01` batch (fixture idempotency, reconcile regression guard,
   platform default, workaround gate warning). ~1 day.
2. Tier 2 — fold 5/6/7 into existing sweep-style stories rather than new epics.
3. Tier 3 — treat 8/9/10 as a small `epic-harness` initiative, or fold into the existing
   initiative as `improv-` entries once the operator agrees.

## Open questions for the operator
- Confirm the system-improvement plan should be an `improv-` epic in the initiative, or a
  set of stories folded into existing epics (recommended: small `epic-harness`).
- Whether the `NEUROCENTER_E2E_HOST_WORKAROUNDS`-ON run should be **blocked** or just
  **warned** during acceptance (recommend: warn + mark verdict as workaround-tainted).
