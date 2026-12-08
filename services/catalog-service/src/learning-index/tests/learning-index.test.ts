import { describe, expect, it } from 'vitest';
import { ConflictException, PreconditionFailedException } from '@nestjs/common';
import type { Pool } from 'pg';
import {
    experienceChunks,
    knowledgeChunks,
    learningChunks,
    learningIndexStale,
    learningSnapshot,
    sha256,
} from '../../../../shared/learning-index.cjs';
import { LearningIndexRepository } from '../learning-index.repository';
import { LearningIndexService } from '../learning-index.service';
import { LearningService } from '../../learning/learning.service';

const PROJECT = 'proj-1';
const ADMIN = { email: 'admin@x.io', activeRole: 'Главный админ' } as const;
const REQ = { headers: {} } as never;

// ---------- Fake pool: routes SQL to canned rows, records everything ----------
interface IFakeState {
    knowledge: Array<Record<string, unknown>>;
    experience: Array<Record<string, unknown>>;
    revision: number;
    state: { snapshot: string; indexed_at: Date | string; revision: number } | null;
    indexRows: Array<Record<string, unknown>>;
    embed: Array<Record<string, unknown>>;
    modelRows: Array<Record<string, unknown>>;
}
function makeFakePool(state: IFakeState) {
    const recorded: Array<{ sql: string; params: unknown[] }> = [];
    const dispatch = async (sql: string, params: unknown[] = []) => {
        recorded.push({ sql, params });
        if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
        if (/FROM projects WHERE id=\$1 FOR SHARE/.test(sql)) return { rows: [{ id: PROJECT }] };
        if (/FROM project_retirements/.test(sql)) return { rows: [] };
        if (/FROM platform_users/.test(sql)) return { rows: [{ enabled: true, is_main_admin: true }] };
        if (/FROM project_members/.test(sql)) return { rows: [{ role: 'Админ проекта' }] };
        // Simulate the DB having applied `AND c.status='approved'` (FR-502 filter in SQL).
        if (/SELECT c\.id,c\.key,c\.version,c\.data,c\.approved_at/.test(sql))
            return { rows: state.knowledge.filter((row) => row.status === 'approved') };
        if (/SELECT e\.id,e\.data,e\.created_at/.test(sql)) return { rows: state.experience };
        if (/SELECT revision FROM project_learning_state/.test(sql)) return { rows: [{ revision: state.revision }] };
        if (/FROM project_learning_index_state/.test(sql)) return { rows: state.state ? [state.state] : [] };
        if (/FROM project_learning_index WHERE project_id/.test(sql)) return { rows: state.indexRows };
        if (/FROM project_embedding_settings/.test(sql)) return { rows: state.embed };
        if (/model_catalog_versions v JOIN model_catalog/.test(sql)) return { rows: state.modelRows };
        // Persist writes so subsequent reads observe them (real-DB semantics).
        if (/DELETE FROM project_learning_index\b/.test(sql)) {
            state.indexRows = [];
            return { rows: [] };
        }
        if (/INSERT INTO project_learning_index\b/.test(sql)) {
            state.indexRows.push({
                chunk_id: params[1], kind: params[2], source_id: params[3], file_path: params[4],
                content: params[5], description: params[6], role: params[7], tags: params[8],
                content_hash: params[9], embedding: params[10] ? (JSON.parse(params[10] as string) as number[]) : null,
            });
            return { rows: [] };
        }
        if (/INSERT INTO project_learning_index_state/.test(sql)) {
            state.state = { snapshot: params[1] as string, indexed_at: new Date(), revision: Number(params[2]) };
            return { rows: [] };
        }
        return { rows: [] };
    };
    const client = { query: dispatch, release: () => undefined };
    return { recorded, query: dispatch, connect: async () => client, end: async () => undefined } as unknown as Pool & {
        recorded: Array<{ sql: string; params: unknown[] }>;
    };
}

const knowledgeRow = (key: string, version: number, title: string, content: string, approved = true) => ({
    id: `cand-${key}`,
    key,
    version,
    data: { kind: 'lesson', title, content, targetAgentId: null },
    status: approved ? 'approved' : 'proposed',
    approved_at: approved ? new Date('2026-01-01T00:00:00.000Z') : null,
});
const experienceRow = (id: string, title: string, summary: string, evidence: Array<{ status: string; summary: string }>) => ({
    id,
    data: { title, summary, outcome: 'success', evidence },
    created_at: new Date('2026-01-02T00:00:00.000Z'),
});

// ============================ Pure cjs (no DB) ============================
describe('FR-311 pure chunking + provenance (shared/learning-index.cjs)', () => {
    it('corpus (3): approved knowledge → one chunk each, kind=knowledge, provenance key+version+approvedAt', () => {
        const chunks = knowledgeChunks([
            { id: 'c1', key: 'db-timeout', version: 3, title: 'Таймаут', content: 'Увеличь таймаут', approvedAt: '2026-01-01T00:00:00.000Z' },
        ]);
        expect(chunks).toHaveLength(1);
        const chunk = chunks[0];
        expect(chunk.kind).toBe('knowledge');
        expect(chunk.id).toBe('knowledge:db-timeout@v3');
        expect(chunk.content).toBe('Таймаут\n\nУвеличь таймаут');
        expect(chunk.contentHash).toBe(sha256('Таймаут\n\nУвеличь таймаут'));
        const provenance = JSON.parse(chunk.tags!) as Record<string, unknown>;
        expect(provenance).toMatchObject({ kind: 'knowledge', key: 'db-timeout', version: 3, approvedAt: '2026-01-01T00:00:00.000Z' });
    });
    it('corpus (4): experience → one chunk each, kind=experience, provenance experienceId+createdAt, evidence inline', () => {
        const chunks = experienceChunks([
            { id: 'e1', title: 'Опыт', summary: 'Суммаризация', outcome: 'success', createdAt: '2026-01-02T00:00:00.000Z', checkSummaries: ['passed: proof'] },
        ]);
        expect(chunks).toHaveLength(1);
        expect(chunks[0].kind).toBe('experience');
        expect(chunks[0].id).toBe('experience:e1');
        expect(chunks[0].content).toContain('Опыт');
        expect(chunks[0].content).toContain('passed: proof');
        const provenance = JSON.parse(chunks[0].tags!) as Record<string, unknown>;
        expect(provenance).toMatchObject({ kind: 'experience', experienceId: 'e1', createdAt: '2026-01-02T00:00:00.000Z' });
    });
    it('snapshot is deterministic and order-independent', () => {
        const a = learningChunks(
            [{ key: 'k1', version: 1, title: 'A', content: 'a', approvedAt: null }],
            [{ id: 'e1', title: 'E', summary: 'e', createdAt: null }],
        );
        const reversed = [a[1], a[0]];
        expect(learningSnapshot(a)).toBe(learningSnapshot(reversed));
        expect(learningSnapshot(a)).not.toBe(learningSnapshot([]));
    });
    it('staleness: differs iff snapshots differ', () => {
        expect(learningIndexStale('x', 'x')).toBe(false);
        expect(learningIndexStale('x', 'y')).toBe(true);
    });
    it('I/O#4: empty / blank records are not indexed', () => {
        expect(knowledgeChunks([{ key: 'k', version: 1, title: '  ', content: '   ', approvedAt: null }])).toHaveLength(0);
        expect(experienceChunks([{ id: 'e', title: '', summary: '', checkSummaries: [] }])).toHaveLength(0);
        expect(knowledgeChunks([])).toHaveLength(0);
    });
    it('I/O#3: provenance is a version, not just an id (key+version distinguish chunks)', () => {
        const v1 = knowledgeChunks([{ key: 'k', version: 1, title: 't', content: 'c', approvedAt: null }]);
        const v2 = knowledgeChunks([{ key: 'k', version: 2, title: 't', content: 'c', approvedAt: null }]);
        expect(v1[0].id).not.toBe(v2[0].id);
        expect(JSON.parse(v1[0].tags!).version).toBe(1);
        expect(JSON.parse(v2[0].tags!).version).toBe(2);
    });
});

// ============================ Repository (fake pool) ============================
describe('FR-311 repository: corpora, stale-guarded search, commit', () => {
    it('I/O#4: only APPROVED knowledge heads are read (FR-502 filter)', async () => {
        const state: IFakeState = {
            knowledge: [knowledgeRow('ok', 1, 'Одобрено', 'content', true), knowledgeRow('no', 1, 'Не одобрено', 'content', false)],
            experience: [], revision: 1, state: null, indexRows: [], embed: [], modelRows: [],
        };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        const client = await pool.connect();
        const records = await repo.knowledgeRecords(client, PROJECT);
        expect(records.map((r) => r.key)).toEqual(['ok']); // proposed 'no' filtered out
        // The filter is enforced in SQL (real DB), not just by the fake.
        expect(pool.recorded.some((r) => /c\.status='approved'/.test(r.sql))).toBe(true);
    });
    it('I/O#2: experience records include evidence summaries', async () => {
        const state: IFakeState = { knowledge: [], experience: [experienceRow('e1', 'T', 'S', [{ status: 'passed', summary: 'proof' }])], revision: 1, state: null, indexRows: [], embed: [], modelRows: [] };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        const client = await pool.connect();
        const records = await repo.experienceRecords(client, PROJECT);
        expect(records[0].checkSummaries).toEqual(['passed: proof']);
    });
    it('I/O#6: search on a STALE index is a defect (not silent)', async () => {
        const state: IFakeState = {
            knowledge: [knowledgeRow('k1', 1, 'T', 'C', true)], experience: [], revision: 5,
            state: { snapshot: 'stale-snapshot', indexed_at: new Date(), revision: 4 }, indexRows: [], embed: [], modelRows: [],
        };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        await expect(repo.search(ADMIN, PROJECT, [1, 0, 0], 10)).rejects.toBeInstanceOf(PreconditionFailedException);
    });
    it('search with no built index → defect (not built)', async () => {
        const state: IFakeState = { knowledge: [knowledgeRow('k1', 1, 'T', 'C', true)], experience: [], revision: 5, state: null, indexRows: [], embed: [], modelRows: [] };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        await expect(repo.search(ADMIN, PROJECT, [1, 0, 0], 10)).rejects.toBeInstanceOf(PreconditionFailedException);
    });
    it('I/O#1/#3/#5: fresh index → cosine top-k hits carry provenance (version), sorted by score', async () => {
        const state: IFakeState = {
            knowledge: [knowledgeRow('k1', 2, 'Знание', 'Содержимое', true)],
            experience: [experienceRow('e1', 'Опыт', 'Суммаризация', [{ status: 'passed', summary: 'proof' }])],
            revision: 5, state: null, indexRows: [], embed: [], modelRows: [],
        };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        const corpus = await repo.readCorpus(ADMIN, PROJECT);
        const chunks = learningChunks(corpus.knowledge, corpus.experience);
        // Fresh state + index rows with distinct embeddings (knowledge near query, experience far).
        state.state = { snapshot: corpus.snapshot, indexed_at: new Date(), revision: corpus.revision };
        state.indexRows = chunks.map((chunk, index) => ({
            chunk_id: chunk.id, kind: chunk.kind, source_id: chunk.id, file_path: chunk.filePath,
            content: chunk.content, description: chunk.description, role: chunk.role, tags: chunk.tags,
            content_hash: chunk.contentHash, embedding: index === 0 ? [1, 0, 0] : [0, 0, 1],
        }));
        const result = await repo.search(ADMIN, PROJECT, [1, 0, 0], 10);
        expect(result.stale).toBe(false);
        expect(result.hits).toHaveLength(2);
        expect(result.hits[0].id).toBe('knowledge:k1@v2'); // highest score first
        expect(result.hits[0].score).toBeCloseTo(1, 5);
        expect(result.hits[0].provenance).toMatchObject({ key: 'k1', version: 2 });
        expect(result.hits[1].id).toBe('experience:e1');
        expect(result.hits[1].provenance).toMatchObject({ experienceId: 'e1' });
    });
    it('commitIndex: replaces index + records snapshot (one txn, level 4)', async () => {
        const state: IFakeState = { knowledge: [], experience: [], revision: 5, state: null, indexRows: [], embed: [], modelRows: [] };
        const pool = makeFakePool(state);
        const repo = new LearningIndexRepository(pool);
        const chunks = knowledgeChunks([{ key: 'k1', version: 1, title: 'T', content: 'C', approvedAt: null }]);
        const result = await repo.commitIndex(ADMIN, PROJECT, chunks, 'snap-123', 5);
        expect(result.indexed).toBe(1);
        const sql = pool.recorded.map((r) => r.sql).join('\n');
        expect(sql).toContain('BEGIN');
        expect(sql).toContain('DELETE FROM project_learning_index');
        expect(sql).toContain('INSERT INTO project_learning_index');
        expect(sql).toContain('INSERT INTO project_learning_index_state');
        expect(sql).toContain('COMMIT');
    });
});

// ============================ Service (fake access + embed) ============================
describe('FR-311 service: build + status (stale detection)', () => {
    function makeService(state: IFakeState) {
        const pool = makeFakePool(state);
        const access = {
            actor: async () => ADMIN,
            resolveProject: async () => ({ id: PROJECT }),
            pool,
            ready: async () => undefined,
        };
        const service = new LearningIndexService(access as never, {} as never);
        (service as unknown as { pool: Pool; repository: LearningIndexRepository }).pool = pool;
        (service as unknown as { repository: LearningIndexRepository }).repository = new LearningIndexRepository(pool);
        return { service, pool };
    }
    it('build: reads corpus → chunks → embeds (injected) → commits index + snapshot', async () => {
        const state: IFakeState = {
            knowledge: [knowledgeRow('k1', 1, 'T', 'C', true)], experience: [experienceRow('e1', 'E', 'S', [])],
            revision: 5, state: null, indexRows: [], embed: [], modelRows: [],
        };
        const { service, pool } = makeService(state);
        const calls: string[][] = [];
        const embed = async (texts: string[]) => {
            calls.push(texts);
            return texts.map((_, index) => [index, 1, 0]);
        };
        const result = await service.build(REQ, PROJECT, embed);
        expect(result.indexed).toBe(2);
        expect(calls.length).toBeGreaterThan(0);
        const sql = pool.recorded.map((r) => r.sql).join('\n');
        expect(sql).toContain('INSERT INTO project_learning_index');
        expect(sql).toContain('INSERT INTO project_learning_index_state');
        expect(result.snapshot).toBe(learningSnapshot(learningChunks(
            [{ key: 'k1', version: 1, title: 'T', content: 'C', approvedAt: '2026-01-01T00:00:00.000Z' }],
            [{ id: 'e1', title: 'E', summary: 'S', createdAt: '2026-01-02T00:00:00.000Z', checkSummaries: [] }],
        )));
    });
    it('I/O#5/#6: status detects staleness after the corpus changes post-build', async () => {
        const state: IFakeState = {
            knowledge: [knowledgeRow('k1', 1, 'T', 'C', true)], experience: [],
            revision: 5, state: null, indexRows: [], embed: [], modelRows: [],
        };
        const { service } = makeService(state);
        await service.build(REQ, PROJECT, async (texts) => texts.map(() => [1, 0, 0]));
        const fresh = await service.status(REQ, PROJECT);
        expect(fresh.built).toBe(true);
        expect(fresh.stale).toBe(false);
        // Corpus changes (a new approved knowledge head) without a re-sync → stale.
        state.knowledge.push(knowledgeRow('k2', 1, 'N2', 'C2', true));
        const stale = await service.status(REQ, PROJECT);
        expect(stale.stale).toBe(true);
    });
    it('build with no pinned embedding model → conflict (consistency, FR-606)', async () => {
        const state: IFakeState = { knowledge: [knowledgeRow('k1', 1, 'T', 'C', true)], experience: [], revision: 5, state: null, indexRows: [], embed: [], modelRows: [] };
        const { service } = makeService(state);
        await expect(service.build(REQ, PROJECT)).rejects.toBeInstanceOf(ConflictException);
    });
});

// ============================ Sync trigger (best-effort reindex) ============================
describe('FR-311 sync trigger: best-effort reindex on corpus mutation', () => {
    const REQUEST_KEY = '66666666-6666-4666-8666-666666666666';
    const CANDIDATE_ID = '55555555-5555-4555-8555-555555555555';
    const EXPERIENCE_ID = '44444444-4444-4444-8444-444444444444';

    function makeTriggerService() {
        const reindexCalls: string[] = [];
        const access = {
            actor: async () => ADMIN,
            resolveProject: async () => ({ id: PROJECT }),
            pool: {} as never,
            ready: async () => undefined,
        };
        const learningIndex = {
            reindex: async (id: string) => {
                reindexCalls.push(id);
                return { indexed: 0, snapshot: '', revision: 0 };
            },
        };
        const service = new LearningService(access as never, learningIndex as never);
        (service as unknown as { repository: unknown }).repository = {
            candidateAction: async () => ({ id: CANDIDATE_ID, action: 'approve' }),
            addExperience: async () => ({ id: EXPERIENCE_ID }),
        };
        return { service, reindexCalls };
    }

    it('approve → reindex fires (knowledge corpus sync)', async () => {
        const { service, reindexCalls } = makeTriggerService();
        await service.candidateAction(REQ, PROJECT, CANDIDATE_ID, { requestKey: REQUEST_KEY, expectedRevision: 0 }, 'approve');
        expect(reindexCalls).toContain(PROJECT);
    });
    it('reject → no reindex (corpus unchanged)', async () => {
        const { service, reindexCalls } = makeTriggerService();
        await service.candidateAction(REQ, PROJECT, CANDIDATE_ID, { requestKey: REQUEST_KEY, expectedRevision: 0 }, 'reject');
        expect(reindexCalls).toEqual([]);
    });
    it('new experience → reindex fires (experience corpus sync)', async () => {
        const { service, reindexCalls } = makeTriggerService();
        await service.recordExperience(REQ, PROJECT, {
            requestKey: REQUEST_KEY,
            expectedRevision: 0,
            title: 'ET',
            summary: 'ES',
            outcome: 'succeeded',
            evidence: [{ kind: 'observation', status: 'passed', summary: 'observed' }],
        });
        expect(reindexCalls).toContain(PROJECT);
    });
});
