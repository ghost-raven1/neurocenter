import { describe, expect, it } from 'vitest';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { Pool } from 'pg';
import { LearningRepository } from '../learning.repository';

const PROJECT = 'proj-1';
const ACTOR = 'admin@example.com';
const HYPOTHESIS_ID = '11111111-1111-4111-8111-111111111111';
const PROOF_CHECK_ID = '22222222-2222-4222-8222-222222222222';
const LATEST_CHECK_ID = '33333333-3333-4333-8333-333333333333';
const CANDIDATE_ID = '44444444-4444-4444-8444-444444444444';
const EXPERIENCE_ID = '55555555-5555-4555-8555-555555555555';
const REQUEST_KEY = '66666666-6666-4666-8666-666666666666';
const REVISION = 5;
const NOW = '2026-01-01T00:00:00.000Z';

const admin = { email: ACTOR, activeRole: 'Админ проекта' };
const dev = { email: 'dev@example.com', activeRole: 'Разработчик' };

/** Minimal fake db for the pure-read repository methods (confirmationThreshold / independentConfirmations). */
function readDb(handler: (sql: string, params: unknown[]) => unknown[]) {
    return { query: async (sql: string, params: unknown[] = []) => ({ rows: handler(sql, params) }) };
}
const noPool = null as unknown as Pool;

describe('confirmationThreshold (FR-501: fail-closed default = 1)', () => {
    it('defaults to 1 when the policy column is NULL', async () => {
        const repo = new LearningRepository(noPool);
        const db = readDb(() => [{ confirmation_threshold: null }]);
        await expect(repo.confirmationThreshold(db, PROJECT)).resolves.toBe(1);
    });
    it('defaults to 1 when the project learning row is missing', async () => {
        const repo = new LearningRepository(noPool);
        const db = readDb(() => []);
        await expect(repo.confirmationThreshold(db, PROJECT)).resolves.toBe(1);
    });
    it('returns the stored threshold', async () => {
        const repo = new LearningRepository(noPool);
        const db = readDb(() => [{ confirmation_threshold: '3' }]);
        await expect(repo.confirmationThreshold(db, PROJECT)).resolves.toBe(3);
    });
    it('falls back to 1 on an invalid stored value', async () => {
        const repo = new LearningRepository(noPool);
        const db = readDb(() => [{ confirmation_threshold: '0' }]);
        await expect(repo.confirmationThreshold(db, PROJECT)).resolves.toBe(1);
    });
});

describe('independentConfirmations (FR-501: DISTINCT (source, origin) among passed checks)', () => {
    const repo = new LearningRepository(noPool);
    const checksOf = (rows: Array<{ data?: Record<string, unknown>; created_by?: string }>) =>
        readDb((sql) => (sql.includes("data->>'result'='passed'") ? rows : []));

    it('counts distinct human confirmers', async () => {
        const db = checksOf([
            { data: { method: 'human_review' }, created_by: 'a@x.io' },
            { data: { method: 'human_review' }, created_by: 'b@x.io' },
            { data: { method: 'human_review' }, created_by: 'c@x.io' },
        ]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(3);
    });
    it('does NOT increase on a repeat of one evidence (same human, 3 checks)', async () => {
        const db = checksOf([
            { data: { method: 'human_review' }, created_by: 'a@x.io' },
            { data: { method: 'human_review' }, created_by: 'a@x.io' },
            { data: { method: 'human_review' }, created_by: 'a@x.io' },
        ]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(1);
    });
    it('collapses retellings by one llm model (same origin+model x3) to a single confirmation', async () => {
        const db = checksOf([
            { data: { method: 'llm_assessment', modelId: 'model-A' } },
            { data: { method: 'llm_assessment', modelId: 'model-A' } },
            { data: { method: 'llm_assessment', modelId: 'model-A' } },
        ]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(1);
    });
    it('counts different llm models as independent (OQ-3: different observers)', async () => {
        const db = checksOf([
            { data: { method: 'llm_assessment', modelId: 'model-A' } },
            { data: { method: 'llm_assessment', modelId: 'model-B' } },
        ]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(2);
    });
    it('collapses llm checks without a recorded model to one (never over-counts)', async () => {
        const db = checksOf([{ data: { method: 'llm_assessment' } }, { data: { method: 'llm_assessment' } }]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(1);
    });
    it('treats a human and an llm confirmation as independent origins', async () => {
        const db = checksOf([
            { data: { method: 'human_review' }, created_by: 'a@x.io' },
            { data: { method: 'llm_assessment', modelId: 'model-A' } },
        ]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(2);
    });
    it('counts zero when there is no passed check', async () => {
        const db = checksOf([]);
        await expect(repo.independentConfirmations(db, PROJECT, HYPOTHESIS_ID)).resolves.toBe(0);
    });
});

describe('setConfirmationPolicy (FR-501: per-project threshold, project admin level>=3)', () => {
    function policyPool(role: string = 'Админ проекта') {
        const recorded: Array<{ sql: string; params: unknown[] }> = [];
        const client = {
            query: async (sql: string, params: unknown[] = []) => {
                recorded.push({ sql, params });
                if (/^BEGIN/.test(sql.trim())) return { rows: [] };
                if (/^(COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [] };
                if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
                if (/FROM projects WHERE id=\$1 FOR SHARE/.test(sql)) return { rows: [{ id: PROJECT }] };
                if (/FROM project_retirements/.test(sql)) return { rows: [] };
                if (/FROM platform_users/.test(sql)) return { rows: [{ enabled: true, is_main_admin: false }] };
                if (/FROM project_members/.test(sql)) return { rows: [{ role }] };
                if (/FROM project_learning_requests/.test(sql)) return { rows: [] };
                if (/INSERT INTO project_learning_state/.test(sql)) return { rows: [] };
                if (/SELECT revision FROM project_learning_state WHERE project_id=\$1 FOR UPDATE/.test(sql))
                    return { rows: [{ revision: String(REVISION) }] };
                if (/UPDATE project_learning_state SET revision/.test(sql)) return { rows: [] };
                if (/UPDATE project_learning_state SET confirmation_threshold/.test(sql)) return { rows: [] };
                if (/INSERT INTO project_learning_history/.test(sql)) return { rows: [] };
                if (/INSERT INTO security_events/.test(sql)) return { rows: [] };
                return { rows: [] };
            },
            release: () => {},
        };
        const pool = { connect: async () => client } as unknown as Pool;
        return { pool, recorded };
    }
    const input = { requestKey: REQUEST_KEY, expectedRevision: REVISION, threshold: 3 };

    it('persists the threshold, bumps the revision and commits', async () => {
        const { pool, recorded } = policyPool();
        const repo = new LearningRepository(pool);
        const result = await repo.setConfirmationPolicy(admin, PROJECT, input);
        expect(result.revision).toBe(REVISION + 1);
        expect(result.result).toEqual({ threshold: 3 });
        const update = recorded.find((r) =>
            /UPDATE project_learning_state SET confirmation_threshold/.test(r.sql),
        );
        expect(update).toBeTruthy();
        expect(update!.params).toEqual([PROJECT, 3]);
        expect(recorded[recorded.length - 1].sql).toBe('COMMIT');
    });
    it('rejects a non-admin (level<3) actor', async () => {
        const { pool, recorded } = policyPool('Разработчик');
        const repo = new LearningRepository(pool);
        await expect(repo.setConfirmationPolicy(dev, PROJECT, input)).rejects.toBeInstanceOf(ForbiddenException);
        expect(recorded.some((r) => /SET confirmation_threshold/.test(r.sql))).toBe(false);
        expect(recorded[recorded.length - 1].sql).toBe('ROLLBACK');
    });
});

/** Candidate row shape for the candidateRows / heads selects. */
function candidateRow(status: string, approved: boolean) {
    return {
        id: CANDIDATE_ID,
        project_id: PROJECT,
        data: { kind: 'lesson', title: 'T', content: 'C' },
        created_by: ACTOR,
        created_at: NOW,
        hypothesis_id: HYPOTHESIS_ID,
        check_id: PROOF_CHECK_ID,
        key: 'k-1',
        version: 1,
        status,
        approved_by: approved ? ACTOR : null,
        approved_at: approved ? NOW : null,
        active: status === 'approved',
        revision: '1',
    };
}
const hypothesisRow = {
    id: HYPOTHESIS_ID,
    project_id: PROJECT,
    data: {
        subject: 'project',
        title: 'H',
        statement: 'S',
        rationale: 'R',
        verificationPlan: 'V',
        experienceIds: [EXPERIENCE_ID],
        origin: 'human',
        device: null,
    },
    created_by: ACTOR,
    created_at: NOW,
    status: 'supported',
    model: null,
    revision: '1',
};
function checkRow(id: string) {
    return {
        id,
        project_id: PROJECT,
        hypothesis_id: HYPOTHESIS_ID,
        data: { method: 'human_review', result: 'passed', summary: 'ok', experienceIds: [EXPERIENCE_ID] },
        created_by: ACTOR,
        created_at: NOW,
        revision: '1',
    };
}
const experienceRow = {
    id: EXPERIENCE_ID,
    project_id: PROJECT,
    data: {
        title: 'ET',
        summary: 'ES',
        outcome: 'succeeded',
        evidence: [{ kind: 'observation', status: 'passed', summary: 'observed' }],
        origin: 'human',
        device: null,
    },
    created_by: ACTOR,
    created_at: NOW,
};

interface CandConfig {
    candidateStatus: string;
    threshold: string | null;
    independentChecks: Array<{ data?: Record<string, unknown>; created_by?: string }>;
    role?: string;
}
/** Full candidateAction transaction routed by SQL shape (stateful: reflects the candidate UPDATE). */
function candidatePool(cfg: CandConfig) {
    const recorded: Array<{ sql: string; params: unknown[] }> = [];
    let status = cfg.candidateStatus;
    let approved = cfg.candidateStatus === 'approved';
    const client = {
        query: async (sql: string, params: unknown[] = []) => {
            recorded.push({ sql, params });
            if (/^BEGIN/.test(sql.trim())) return { rows: [] };
            if (/^(COMMIT|ROLLBACK)/.test(sql.trim())) return { rows: [] };
            if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
            if (/FROM projects WHERE id=\$1 FOR SHARE/.test(sql)) return { rows: [{ id: PROJECT }] };
            if (/FROM project_retirements/.test(sql)) return { rows: [] };
            if (/FROM platform_users/.test(sql)) return { rows: [{ enabled: true, is_main_admin: false }] };
            if (/FROM project_members/.test(sql)) return { rows: [{ role: cfg.role ?? 'Админ проекта' }] };
            if (/FROM project_learning_requests/.test(sql)) return { rows: [] };
            if (/INSERT INTO project_learning_state/.test(sql)) return { rows: [] };
            if (/SELECT revision FROM project_learning_state WHERE project_id=\$1 FOR UPDATE/.test(sql))
                return { rows: [{ revision: String(REVISION) }] };
            if (/UPDATE project_learning_state SET revision/.test(sql)) return { rows: [] };
            // confirmationThreshold read
            if (/SELECT confirmation_threshold FROM project_learning_state/.test(sql))
                return { rows: [{ confirmation_threshold: cfg.threshold }] };
            // independentConfirmations read
            if (/SELECT data, created_by FROM project_learning_checks/.test(sql))
                return { rows: cfg.independentChecks };
            // candidateRows (specific id)
            if (/FROM project_learning_candidates c WHERE c\.project_id=\$1 AND c\.id=ANY/.test(sql))
                return { rows: [candidateRow(status, approved)] };
            // supportingCheck: hypothesis + its checks
            if (/FROM project_learning_hypotheses WHERE project_id=\$1 AND id=\$2/.test(sql))
                return { rows: [hypothesisRow] };
            if (/row_number\(\) OVER\(PARTITION BY hypothesis_id/.test(sql)) return { rows: [] };
            if (/data->>'method'='human_review' ORDER BY revision DESC LIMIT 1/.test(sql))
                return { rows: [checkRow(LATEST_CHECK_ID)] };
            if (/FROM project_learning_checks WHERE project_id=\$1 AND hypothesis_id=\$2 AND id=\$3/.test(sql))
                return { rows: [checkRow(String(params[2]))] };
            if (/FROM project_learning_experiences WHERE project_id=\$1 AND id=ANY/.test(sql))
                return { rows: [experienceRow] };
            // candidate mutation + heads
            if (/UPDATE project_learning_candidates SET status='approved'/.test(sql)) {
                status = 'approved';
                approved = true;
                return { rows: [] };
            }
            if (/INSERT INTO project_learning_heads/.test(sql)) return { rows: [] };
            // context(): active heads + revision
            if (/FROM project_learning_heads h JOIN project_learning_candidates/.test(sql))
                return { rows: [candidateRow('approved', true)] };
            if (/SELECT revision FROM project_learning_state WHERE project_id=\$1/.test(sql))
                return { rows: [{ revision: String(REVISION + 1) }] };
            if (/INSERT INTO project_learning_history/.test(sql)) return { rows: [] };
            if (/INSERT INTO security_events/.test(sql)) return { rows: [] };
            return { rows: [] };
        },
        release: () => {},
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { pool, recorded };
}
const actionInput = { requestKey: REQUEST_KEY, expectedRevision: REVISION };

describe('candidateAction (FR-501: threshold activation + preserved human path)', () => {
    const humanChecks = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
            data: { method: 'human_review' as const },
            created_by: `peer${i}@x.io`,
        }));

    it('activates a proposed candidate via the confirmation policy when independent >= threshold', async () => {
        const { pool, recorded } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '3',
            independentChecks: humanChecks(3),
        });
        const repo = new LearningRepository(pool);
        const result = await repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate');
        expect(result.result.candidate.status).toBe('approved');
        const update = recorded.find((r) => /UPDATE project_learning_candidates SET status='approved'/.test(r.sql));
        expect(update).toBeTruthy();
        expect(recorded.some((r) => /INSERT INTO project_learning_heads/.test(r.sql))).toBe(true);
        expect(recorded[recorded.length - 1].sql).toBe('COMMIT');
    });

    it('does NOT activate when independent confirmations are below the threshold', async () => {
        const { pool, recorded } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '3',
            independentChecks: humanChecks(1),
        });
        const repo = new LearningRepository(pool);
        await expect(
            repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate'),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(recorded.some((r) => /UPDATE project_learning_candidates SET status='approved'/.test(r.sql))).toBe(false);
        expect(recorded.some((r) => /INSERT INTO project_learning_heads/.test(r.sql))).toBe(false);
        expect(recorded[recorded.length - 1].sql).toBe('ROLLBACK');
    });

    it('repeat of one evidence does not reach the threshold (same human x3, threshold 3)', async () => {
        const { pool } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '3',
            independentChecks: [{ data: { method: 'human_review' }, created_by: 'a@x.io' },
                { data: { method: 'human_review' }, created_by: 'a@x.io' },
                { data: { method: 'human_review' }, created_by: 'a@x.io' }],
        });
        const repo = new LearningRepository(pool);
        await expect(
            repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate'),
        ).rejects.toBeInstanceOf(ConflictException);
    });

    it('retellings by one llm model do not reach the threshold (model-A x3, threshold 3)', async () => {
        const { pool } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '3',
            independentChecks: [
                { data: { method: 'llm_assessment', modelId: 'model-A' } },
                { data: { method: 'llm_assessment', modelId: 'model-A' } },
                { data: { method: 'llm_assessment', modelId: 'model-A' } },
            ],
        });
        const repo = new LearningRepository(pool);
        await expect(
            repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate'),
        ).rejects.toBeInstanceOf(ConflictException);
    });

    it('different llm models reach the threshold and activate (OQ-3)', async () => {
        const { pool, recorded } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '2',
            independentChecks: [
                { data: { method: 'llm_assessment', modelId: 'model-A' } },
                { data: { method: 'llm_assessment', modelId: 'model-B' } },
            ],
        });
        const repo = new LearningRepository(pool);
        const result = await repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate');
        expect(result.result.candidate.status).toBe('approved');
        expect(recorded.some((r) => /INSERT INTO project_learning_heads/.test(r.sql))).toBe(true);
    });

    it('preserves the human path: approve still approves a proposed candidate (independent of threshold)', async () => {
        const { pool, recorded } = candidatePool({
            candidateStatus: 'proposed',
            threshold: '3',
            independentChecks: [],
        });
        const repo = new LearningRepository(pool);
        const result = await repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'approve');
        expect(result.result.candidate.status).toBe('approved');
        expect(recorded.some((r) => /INSERT INTO project_learning_heads/.test(r.sql))).toBe(true);
        expect(recorded[recorded.length - 1].sql).toBe('COMMIT');
    });

    it('preserves the human path: an approved candidate activates regardless of threshold', async () => {
        const { pool, recorded } = candidatePool({
            candidateStatus: 'approved',
            threshold: '5',
            independentChecks: [],
        });
        const repo = new LearningRepository(pool);
        const result = await repo.candidateAction(admin, PROJECT, CANDIDATE_ID, actionInput, 'activate');
        expect(result.result.candidate.status).toBe('approved');
        expect(recorded.some((r) => /INSERT INTO project_learning_heads/.test(r.sql))).toBe(true);
        expect(recorded[recorded.length - 1].sql).toBe('COMMIT');
    });
});
