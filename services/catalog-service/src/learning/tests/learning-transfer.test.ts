import { describe, expect, it } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Pool } from 'pg';
import { LearningRepository } from '../learning.repository';
import { publicationHash } from '../../publication/publication-validation';
import { normalizeLearningTransferInput } from '../../../../shared/project-learning.cjs';

const SOURCE = 'proj-a';
const TARGET = 'proj-b';
const ACTOR = 'admin@example.com';
const NOW = '2026-01-01T00:00:00.000Z';
const CAND_A = '11111111-1111-4111-8111-111111111111';
const HYP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHK_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHK_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EXP_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const MISSING = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const REQUEST_KEY = '66666666-6666-4666-8666-666666666666';
const TARGET_REVISION = 5;
const SOURCE_REVISION = 7;

const mainAdmin = { email: ACTOR, activeRole: 'Главный админ' };
const projectAdmin = { email: 'pa@example.com', activeRole: 'Админ проекта' };

/** Source (A) candidate + its supporting subgraph, as raw db rows. */
const candidateRow = {
    id: CAND_A,
    project_id: SOURCE,
    hypothesis_id: HYP_A,
    check_id: CHK_A,
    key: 'lesson-1',
    version: '1',
    data: { kind: 'lesson', title: 'T', content: 'C' },
    status: 'approved',
    revision: '1',
    created_by: 'author@x.io',
    created_at: NOW,
};
const hypothesisRow = {
    id: HYP_A,
    project_id: SOURCE,
    data: {
        subject: 'project',
        title: 'H',
        statement: 'S',
        rationale: 'R',
        verificationPlan: 'V',
        experienceIds: [EXP_A],
    },
    model: null,
    status: 'supported',
    revision: '1',
    created_by: 'author@x.io',
    created_at: NOW,
};
const checkA = {
    id: CHK_A,
    project_id: SOURCE,
    hypothesis_id: HYP_A,
    data: { method: 'human_review', result: 'passed', summary: 'ok', experienceIds: [EXP_A] },
    revision: '1',
    created_by: 'reviewer1@x.io',
    created_at: NOW,
};
const checkB = {
    id: CHK_B,
    project_id: SOURCE,
    hypothesis_id: HYP_A,
    data: { method: 'llm_assessment', result: 'passed', summary: 'ok', experienceIds: [EXP_A], modelId: 'model-A' },
    revision: '2',
    created_by: 'reviewer2@x.io',
    created_at: NOW,
};
const experienceRow = {
    id: EXP_A,
    project_id: SOURCE,
    data: {
        title: 'ET',
        summary: 'ES',
        outcome: 'succeeded',
        evidence: [{ kind: 'observation', status: 'passed', summary: 'obs' }],
        origin: 'human',
        device: null,
    },
    created_by: 'author@x.io',
    created_at: NOW,
};

interface TransferCfg {
    role?: string;
    isMainAdmin?: boolean;
    memberRole?: string;
    sourceRevision?: number;
    targetRevision?: number;
    candidate?: Record<string, unknown> | null;
    hypothesis?: Record<string, unknown> | null;
    checks?: Array<Record<string, unknown>>;
    experiences?: Array<Record<string, unknown>>;
    standaloneExperience?: Record<string, unknown> | null;
    oldRequest?: { request_hash: string; result: unknown } | null;
}
/** Fake pool routing the transfer transaction by SQL shape. */
function transferPool(cfg: TransferCfg) {
    const recorded: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
        query: async (sql: string, params: unknown[] = []) => {
            recorded.push({ sql, params });
            const q = sql.trim();
            if (/^BEGIN/.test(q)) return { rows: [] };
            if (/^(COMMIT|ROLLBACK)/.test(q)) return { rows: [] };
            if (/pg_advisory_xact_lock/.test(q)) return { rows: [] };
            // authorizeLearning (source then target): projects / retirements / platform_users / members
            if (/FROM projects WHERE id=\$1 FOR SHARE/.test(q)) return { rows: [{ id: params[0] }] };
            if (/FROM project_retirements/.test(q)) return { rows: [] };
            if (/FROM platform_users/.test(q)) return { rows: [{ enabled: true, is_main_admin: cfg.isMainAdmin ?? true }] };
            if (/FROM project_members/.test(q)) return { rows: [{ role: cfg.memberRole ?? 'Админ проекта' }] };
            // idempotency
            if (/FROM project_learning_requests WHERE actor=\$1 AND request_key=\$2/.test(q))
                return { rows: cfg.oldRequest ? [cfg.oldRequest] : [] };
            // state row + revisions
            if (/INSERT INTO project_learning_state\(project_id\)/.test(q)) return { rows: [] };
            if (/SELECT revision FROM project_learning_state WHERE project_id=\$1 FOR UPDATE/.test(q))
                return { rows: [{ revision: String(cfg.targetRevision ?? TARGET_REVISION) }] };
            if (/SELECT revision FROM project_learning_state WHERE project_id=\$1/.test(q))
                return { rows: [{ revision: String(cfg.sourceRevision ?? SOURCE_REVISION) }] };
            if (/UPDATE project_learning_state SET revision/.test(q)) return { rows: [] };
            // candidate subgraph (source A)
            if (/FROM project_learning_candidates WHERE project_id=\$1 AND id=\$2/.test(q))
                return { rows: cfg.candidate ? [cfg.candidate] : [] };
            if (/FROM project_learning_hypotheses WHERE project_id=\$1 AND id=\$2/.test(q))
                return { rows: cfg.hypothesis ? [cfg.hypothesis] : [] };
            if (/FROM project_learning_checks WHERE project_id=\$1 AND hypothesis_id=\$2 ORDER BY/.test(q))
                return { rows: cfg.checks ?? [] };
            if (/FROM project_learning_experiences WHERE project_id=\$1 AND id=ANY/.test(q))
                return { rows: cfg.experiences ?? [] };
            if (/FROM project_learning_experiences WHERE project_id=\$1 AND id=\$2/.test(q))
                return { rows: cfg.standaloneExperience ? [cfg.standaloneExperience] : [] };
            // inserts (target B)
            if (/INSERT INTO project_learning_experiences/.test(q)) return { rows: [] };
            if (/INSERT INTO project_learning_hypotheses/.test(q)) return { rows: [] };
            if (/INSERT INTO project_learning_checks/.test(q)) return { rows: [] };
            if (/INSERT INTO project_learning_candidates/.test(q)) return { rows: [] };
            // next version for the key in B
            if (/SELECT coalesce\(max\(version\),0\)\+1 AS version/.test(q)) return { rows: [{ version: 1 }] };
            // history / security / request
            if (/INSERT INTO project_learning_history/.test(q)) return { rows: [] };
            if (/INSERT INTO security_events/.test(q)) return { rows: [] };
            if (/INSERT INTO project_learning_requests/.test(q)) return { rows: [] };
            return { rows: [] };
        },
        release: () => {},
    };
    const pool = { connect: async () => client } as unknown as Pool;
    return { pool, recorded };
}
const fullInput = (units: Array<{ type: 'candidate' | 'experience'; id: string }>) => ({
    requestKey: REQUEST_KEY,
    expectedRevision: TARGET_REVISION,
    sourceProjectId: SOURCE,
    units,
    targetProjectId: TARGET,
});
const candidateInsert = (recorded: Array<{ sql: string; params: unknown[] }>) =>
    recorded.find((r) => /INSERT INTO project_learning_candidates/.test(r.sql));
const provenanceOf = (recorded: Array<{ sql: string; params: unknown[] }>) => {
    const insert = candidateInsert(recorded);
    if (!insert) return null;
    // params: [id, project_id, hypothesis_id, check_id, key, version, data, status, revision, created_by, transfer_provenance]
    return JSON.parse(String(insert.params[10]));
};

describe('FR-504 transfer: RBAC (main-admin only)', () => {
    it('rejects a non-main-admin (project admin, level 3 < 4) with Forbidden and rolls back', async () => {
        const { pool, recorded } = transferPool({ role: 'Админ проекта', isMainAdmin: false, memberRole: 'Админ проекта' });
        const repo = new LearningRepository(pool);
        await expect(
            repo.transferUnits(projectAdmin, fullInput([{ type: 'candidate', id: CAND_A }])),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(candidateInsert(recorded)).toBeUndefined();
        expect(recorded[recorded.length - 1].sql).toBe('ROLLBACK');
    });
});

describe('FR-504 transfer: point transfer of a knowledge candidate', () => {
    it('copies candidate + hypothesis + checks + experiences into B as a PROPOSED candidate with provenance', async () => {
        const { pool, recorded } = transferPool({
            candidate: candidateRow,
            hypothesis: hypothesisRow,
            checks: [checkA],
            experiences: [experienceRow],
        });
        const repo = new LearningRepository(pool);
        const result = await repo.transferUnits(mainAdmin, fullInput([{ type: 'candidate', id: CAND_A }]));
        // Target revision bumped (5 -> 6); source untouched.
        expect(result.revision).toBe(TARGET_REVISION + 1);
        expect(result.result.sourceProjectId).toBe(SOURCE);
        expect(result.result.targetProjectId).toBe(TARGET);
        expect(result.result.transferred).toHaveLength(1);
        expect(result.result.transferred[0]).toMatchObject({ type: 'candidate', sourceId: CAND_A, key: 'lesson-1', version: 1 });
        expect(result.result.skipped).toEqual([]);
        // The candidate is materialized in B as 'proposed' (never approved) -> stays out of context.
        const insert = candidateInsert(recorded)!;
        expect(insert).toBeTruthy();
        expect(insert.params[7]).toBe('proposed');
        expect(insert.params[0]).not.toBe(CAND_A); // new id in B (copy, not reference)
        // Provenance: source project + source snapshot revision + actor.
        const provenance = provenanceOf(recorded)!;
        expect(provenance.sourceProjectId).toBe(SOURCE);
        expect(provenance.sourceVersion).toBe(SOURCE_REVISION);
        expect(provenance.actor).toBe(ACTOR);
        expect(provenance.sha256).toMatch(/^[a-f0-9]{64}$/);
        // Supporting subgraph copied into B (hypothesis + checks + experiences).
        expect(recorded.some((r) => /INSERT INTO project_learning_hypotheses/.test(r.sql))).toBe(true);
        expect(recorded.some((r) => /INSERT INTO project_learning_checks/.test(r.sql))).toBe(true);
        expect(recorded.some((r) => /INSERT INTO project_learning_experiences/.test(r.sql))).toBe(true);
        // Committed (no error).
        expect(recorded[recorded.length - 1].sql).toBe('COMMIT');
    });

    it('preserves independence-relevant fields on the copied checks (FR-501 cycle works in B)', async () => {
        const { pool, recorded } = transferPool({
            candidate: candidateRow,
            hypothesis: hypothesisRow,
            checks: [checkA, checkB],
            experiences: [experienceRow],
        });
        const repo = new LearningRepository(pool);
        await repo.transferUnits(mainAdmin, fullInput([{ type: 'candidate', id: CAND_A }]));
        const checkInserts = recorded.filter((r) => /INSERT INTO project_learning_checks/.test(r.sql));
        expect(checkInserts).toHaveLength(2);
        // Each copied check keeps its author + method/result/model (origin/source of independence).
        const dataOf = (r: { params: unknown[] }) => JSON.parse(String(r.params[3]));
        const authors = checkInserts.map((r) => r.params[5]).sort();
        expect(authors).toEqual(['reviewer1@x.io', 'reviewer2@x.io']);
        const methods = checkInserts.map((r) => dataOf(r).method).sort();
        expect(methods).toEqual(['human_review', 'llm_assessment']);
        const llm = checkInserts.find((r) => dataOf(r).method === 'llm_assessment')!;
        expect(dataOf(llm).modelId).toBe('model-A');
        expect(dataOf(llm).result).toBe('passed');
    });
});

describe('FR-504 transfer: standalone experience', () => {
    it('copies an experience into B with provenance (no candidate)', async () => {
        const { pool, recorded } = transferPool({ standaloneExperience: experienceRow });
        const repo = new LearningRepository(pool);
        const result = await repo.transferUnits(mainAdmin, fullInput([{ type: 'experience', id: EXP_A }]));
        expect(result.result.transferred).toHaveLength(1);
        expect(result.result.transferred[0]).toMatchObject({ type: 'experience', sourceId: EXP_A });
        expect(candidateInsert(recorded)).toBeUndefined();
        const expInsert = recorded.find((r) => /INSERT INTO project_learning_experiences/.test(r.sql));
        expect(expInsert).toBeTruthy();
        expect(expInsert!.params[0]).not.toBe(EXP_A);
        const prov = JSON.parse(String(expInsert!.params[4]));
        expect(prov.sourceProjectId).toBe(SOURCE);
        expect(prov.sourceVersion).toBe(SOURCE_REVISION);
    });
});

describe('FR-504 transfer: snapshot + idempotency + edge cases', () => {
    it('skips a candidate whose source is missing (404-equivalent) but still commits', async () => {
        const { pool } = transferPool({}); // no source rows
        const repo = new LearningRepository(pool);
        const result = await repo.transferUnits(mainAdmin, fullInput([{ type: 'candidate', id: MISSING }]));
        expect(result.result.transferred).toEqual([]);
        expect(result.result.skipped).toEqual([
            { type: 'candidate', sourceId: MISSING, reason: expect.any(String) },
        ]);
    });

    it('rejects a same-project transfer (source === target)', async () => {
        const { pool } = transferPool({});
        const repo = new LearningRepository(pool);
        await expect(
            repo.transferUnits(mainAdmin, { ...fullInput([{ type: 'candidate', id: CAND_A }]), targetProjectId: SOURCE }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('is idempotent: a repeated request_key returns the recorded result without re-inserting (no-op)', async () => {
        const first = transferPool({
            candidate: candidateRow,
            hypothesis: hypothesisRow,
            checks: [checkA],
            experiences: [experienceRow],
        });
        const repo = new LearningRepository(first.pool);
        const input = fullInput([{ type: 'candidate', id: CAND_A }]);
        const firstResult = await repo.transferUnits(mainAdmin, input);
        expect(firstResult.result.transferred).toHaveLength(1);
        // Second call, same actor + request_key: the requests table now returns the recorded result.
        const requestHash = publicationHash({
            projectId: TARGET,
            role: mainAdmin.activeRole,
            action: 'transfer',
            input,
        });
        const second = transferPool({ oldRequest: { request_hash: requestHash, result: firstResult } });
        const repo2 = new LearningRepository(second.pool);
        const secondResult = await repo2.transferUnits(mainAdmin, input);
        expect(secondResult).toEqual(firstResult);
        // No candidate was re-inserted on the no-op path.
        expect(candidateInsert(second.recorded)).toBeUndefined();
        expect(second.recorded.some((r) => /INSERT INTO project_learning_candidates/.test(r.sql))).toBe(false);
    });

    it('conflicts when the request_key was already used for a different transfer', async () => {
        const { pool } = transferPool({ oldRequest: { request_hash: 'deadbeef', result: { x: 1 } } });
        const repo = new LearningRepository(pool);
        await expect(repo.transferUnits(mainAdmin, fullInput([{ type: 'candidate', id: CAND_A }])))
            .rejects.toBeInstanceOf(ConflictException);
    });
});

describe('FR-504 transfer: input is explicit (non-bulk)', () => {
    it('rejects an empty units list', () => {
        expect(() =>
            normalizeLearningTransferInput({
                requestKey: REQUEST_KEY,
                expectedRevision: 5,
                sourceProjectId: SOURCE,
                units: [],
            }),
        ).toThrow();
    });
    it('rejects an unknown unit type / non-uuid id / duplicate unit', () => {
        const base = { requestKey: REQUEST_KEY, expectedRevision: 5, sourceProjectId: SOURCE };
        expect(() => normalizeLearningTransferInput({ ...base, units: [{ type: 'all', id: CAND_A }] })).toThrow();
        expect(() => normalizeLearningTransferInput({ ...base, units: [{ type: 'candidate', id: 'not-a-uuid' }] })).toThrow();
        expect(() =>
            normalizeLearningTransferInput({ ...base, units: [{ type: 'candidate', id: CAND_A }, { type: 'candidate', id: CAND_A }] }),
        ).toThrow();
    });
    it('accepts an explicit mixed list of candidate + experience units', () => {
        const input = normalizeLearningTransferInput({
            requestKey: REQUEST_KEY,
            expectedRevision: 5,
            sourceProjectId: SOURCE,
            units: [
                { type: 'candidate', id: CAND_A },
                { type: 'experience', id: EXP_A },
            ],
        });
        expect(input.units).toHaveLength(2);
        expect(input.sourceProjectId).toBe(SOURCE);
    });
});
