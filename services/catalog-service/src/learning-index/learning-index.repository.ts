import { PreconditionFailedException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import type { IAccessActor } from '../access/access.model';
import { authorizeLearning } from '../learning/learning-access';
import { rollbackLearningTransaction } from '../learning/learning-transaction';
import {
    learningChunks,
    learningIndexStale,
    learningSnapshot,
} from '../../../shared/learning-index.cjs';
import type {
    ILearningExperienceRecord,
    ILearningIndexChunk,
    ILearningKnowledgeRecord,
} from '../../../shared/learning-index.cjs';

/** FR-311 (ticket 13): knowledge (approved heads) + experience search corpora. */
type TDb = Pick<PoolClient, 'query'>;

interface IIndexRow {
    chunk_id: string;
    kind: string;
    source_id: string;
    file_path: string;
    content: string;
    description: string | null;
    role: string | null;
    tags: string | null;
    content_hash: string;
    embedding: number[] | null;
}
interface IIndexStateRow {
    snapshot: string;
    indexed_at: Date | string;
    revision: string | number;
}
export interface ILearningIndexState {
    snapshot: string;
    indexedAt: string;
    revision: number;
}
export interface ILearningIndexHit {
    id: string;
    kind: 'knowledge' | 'experience';
    content: string;
    description: string | null;
    score: number;
    provenance: Record<string, unknown>;
}
export interface ILearningIndexSearchResult {
    snapshot: string;
    stale: false;
    hits: ILearningIndexHit[];
}

const timestamp = (value: Date | string) => new Date(value).toISOString();

function cosine(a: number[], b: number[]): number {
    let dot = 0,
        normA = 0,
        normB = 0;
    const length = Math.min(a.length, b.length);
    for (let index = 0; index < length; index++) {
        dot += a[index] * b[index];
        normA += a[index] * a[index];
        normB += b[index] * b[index];
    }
    if (!normA || !normB) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Корпус (3) одобренные знания = approved heads (FR-502); корпус (4) опыт =
 * записи FR-501 (experiences + их evidence). Провенанс — версия записи.
 */
export class LearningIndexRepository {
    constructor(readonly pool: Pool) {}

    async knowledgeRecords(db: TDb, projectId: string): Promise<ILearningKnowledgeRecord[]> {
        const { rows } = await db.query(
            `SELECT c.id,c.key,c.version,c.data,c.approved_at
             FROM project_learning_heads h
             JOIN project_learning_candidates c
               ON c.project_id=h.project_id AND c.id=h.candidate_id
             WHERE h.project_id=$1 AND c.status='approved'
             ORDER BY h.key`,
            [projectId],
        );
        return rows.map((row) => {
            const data = (row.data ?? {}) as Record<string, unknown>;
            return {
                id: String(row.id),
                key: String(row.key),
                version: Number(row.version),
                kind: (data.kind as 'lesson' | 'instruction' | undefined) ?? 'lesson',
                title: (data.title as string | undefined) ?? '',
                content: (data.content as string | undefined) ?? '',
                targetAgentId: (data.targetAgentId as string | undefined) ?? null,
                approvedAt: row.approved_at ? timestamp(row.approved_at as Date | string) : null,
            };
        });
    }
    async experienceRecords(db: TDb, projectId: string): Promise<ILearningExperienceRecord[]> {
        const { rows } = await db.query(
            `SELECT e.id,e.data,e.created_at
             FROM project_learning_experiences e
             WHERE e.project_id=$1
             ORDER BY e.created_at DESC,e.id DESC`,
            [projectId],
        );
        return rows.map((row) => {
            const data = (row.data ?? {}) as Record<string, unknown>;
            const evidence = Array.isArray(data.evidence) ? data.evidence : [];
            return {
                id: String(row.id),
                title: (data.title as string | undefined) ?? '',
                summary: (data.summary as string | undefined) ?? '',
                outcome: (data.outcome as string | undefined) ?? null,
                createdAt: timestamp(row.created_at as Date | string),
                checkSummaries: evidence
                    .filter(
                        (item): item is { status?: string; summary: string } =>
                            !!item && typeof (item as { summary?: unknown }).summary === 'string',
                    )
                    .map((item) => `${item.status ?? 'unknown'}: ${item.summary}`.trim()),
            };
        });
    }
    async revision(db: TDb, projectId: string): Promise<number> {
        return Number(
            (
                await db.query<{ revision: string | number }>(
                    'SELECT revision FROM project_learning_state WHERE project_id=$1',
                    [projectId],
                )
            ).rows[0]?.revision ?? 0,
        );
    }
    async readState(db: TDb, projectId: string): Promise<ILearningIndexState | null> {
        const { rows } = await db.query<IIndexStateRow>(
            'SELECT snapshot,indexed_at,revision FROM project_learning_index_state WHERE project_id=$1',
            [projectId],
        );
        const row = rows[0];
        return row
            ? {
                  snapshot: row.snapshot,
                  indexedAt: timestamp(row.indexed_at),
                  revision: Number(row.revision),
              }
            : null;
    }
    async readIndexRows(db: TDb, projectId: string): Promise<IIndexRow[]> {
        const { rows } = await db.query<IIndexRow>(
            `SELECT chunk_id,kind,source_id,file_path,content,description,role,tags,content_hash,embedding
             FROM project_learning_index WHERE project_id=$1`,
            [projectId],
        );
        return rows;
    }

    /** Чтение корпуса + актуальный снимок в одной REPEATABLE READ транзакции. */
    async readCorpus(
        actor: IAccessActor,
        projectId: string,
    ): Promise<{ knowledge: ILearningKnowledgeRecord[]; experience: ILearningExperienceRecord[]; revision: number; snapshot: string }> {
        return this.read(actor, projectId, async (db) => {
            const knowledge = await this.knowledgeRecords(db, projectId),
                experience = await this.experienceRecords(db, projectId),
                revision = await this.revision(db, projectId);
            return { knowledge, experience, revision, snapshot: learningSnapshot(learningChunks(knowledge, experience)) };
        });
    }

    /**
     * Search со stale-guard: индексируется только актуальное состояние корпуса.
     * Протухший индекс (снимок корпуса изменился с момента build) → дефект,
     * не тихий stale (FR-311).
     */
    async search(
        actor: IAccessActor,
        projectId: string,
        queryEmbedding: number[],
        limit: number,
    ): Promise<ILearningIndexSearchResult> {
        return this.read(actor, projectId, async (db) => {
            const state = await this.readState(db, projectId);
            if (!state) throw new PreconditionFailedException('Индекс знаний ещё не построен.');
            const { knowledge, experience } = {
                knowledge: await this.knowledgeRecords(db, projectId),
                experience: await this.experienceRecords(db, projectId),
            };
            const current = learningSnapshot(learningChunks(knowledge, experience));
            if (learningIndexStale(state.snapshot, current))
                throw new PreconditionFailedException(
                    'Индекс знаний устарел: данные обучения изменились после синхронизации. Пересинхронизируйте.',
                );
            const rows = await this.readIndexRows(db, projectId);
            const hits: ILearningIndexHit[] = rows
                .map((row) => {
                    const embedding = row.embedding;
                    const score = embedding ? cosine(embedding, queryEmbedding) : 0;
                    let provenance: Record<string, unknown> = {};
                    if (row.tags) {
                        try {
                            provenance = JSON.parse(row.tags);
                        } catch {
                            provenance = {};
                        }
                    }
                    return {
                        id: row.chunk_id,
                        kind: row.kind as 'knowledge' | 'experience',
                        content: row.content,
                        description: row.description,
                        score,
                        provenance,
                    };
                })
                .sort((a, b) => b.score - a.score)
                .slice(0, limit);
            return { snapshot: state.snapshot, stale: false as const, hits };
        });
    }

    /** Запись индекса + снимка в одной транзакции (level 4, main-admin). */
    async commitIndex(
        actor: IAccessActor,
        projectId: string,
        chunks: readonly ILearningIndexChunk[],
        snapshot: string,
        revision: number,
    ): Promise<{ indexed: number }> {
        const db = await this.pool.connect();
        let discard = false;
        try {
            await db.query('BEGIN');
            await authorizeLearning(db, actor, projectId, 4);
            await this.writeIndex(db, projectId, chunks, snapshot, revision);
            await db.query('COMMIT');
            return { indexed: chunks.length };
        } catch (error) {
            discard = await rollbackLearningTransaction(db);
            throw error;
        } finally {
            db.release(discard);
        }
    }

    /**
     * Системная пересинхронизация (trigger после уже авторизованной мутации
     * approve/опыт): пишет только производный индекс, без learning-RBAC.
     */
    async commitIndexSystem(
        projectId: string,
        chunks: readonly ILearningIndexChunk[],
        snapshot: string,
        revision: number,
    ): Promise<{ indexed: number }> {
        const db = await this.pool.connect();
        let discard = false;
        try {
            await db.query('BEGIN');
            await this.writeIndex(db, projectId, chunks, snapshot, revision);
            await db.query('COMMIT');
            return { indexed: chunks.length };
        } catch (error) {
            discard = await rollbackLearningTransaction(db);
            throw error;
        } finally {
            db.release(discard);
        }
    }

    /** Системное чтение корпуса (без learning-RBAC) для trigger-ресинхронизации. */
    async readCorpusSystem(
        projectId: string,
    ): Promise<{ knowledge: ILearningKnowledgeRecord[]; experience: ILearningExperienceRecord[]; revision: number; snapshot: string }> {
        return this.readSystem(async (db) => {
            const knowledge = await this.knowledgeRecords(db, projectId),
                experience = await this.experienceRecords(db, projectId),
                revision = await this.revision(db, projectId);
            return { knowledge, experience, revision, snapshot: learningSnapshot(learningChunks(knowledge, experience)) };
        });
    }

    private async writeIndex(
        db: PoolClient,
        projectId: string,
        chunks: readonly ILearningIndexChunk[],
        snapshot: string,
        revision: number,
    ): Promise<void> {
        await db.query('DELETE FROM project_learning_index WHERE project_id=$1', [projectId]);
        for (const chunk of chunks) {
            await db.query(
                `INSERT INTO project_learning_index
                   (project_id,chunk_id,kind,source_id,file_path,content,description,role,tags,content_hash,embedding)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                    projectId,
                    chunk.id,
                    chunk.kind,
                    chunk.id,
                    chunk.filePath,
                    chunk.content,
                    chunk.description,
                    chunk.role,
                    chunk.tags,
                    chunk.contentHash,
                    chunk.embedding ? JSON.stringify(chunk.embedding) : null,
                ],
            );
        }
        await db.query(
            `INSERT INTO project_learning_index_state(project_id,snapshot,revision,indexed_at)
             VALUES($1,$2,$3,now())
             ON CONFLICT (project_id) DO UPDATE SET snapshot=EXCLUDED.snapshot,
               revision=EXCLUDED.revision,indexed_at=EXCLUDED.indexed_at`,
            [projectId, snapshot, revision],
        );
    }

    private async readSystem<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
        const db = await this.pool.connect();
        let discard = false;
        try {
            await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
            const result = await work(db);
            await db.query('COMMIT');
            return result;
        } catch (error) {
            discard = await rollbackLearningTransaction(db);
            throw error;
        } finally {
            db.release(discard);
        }
    }

    private async read<T>(
        actor: IAccessActor,
        projectId: string,
        work: (db: PoolClient) => Promise<T>,
    ): Promise<T> {
        const db = await this.pool.connect();
        let discard = false;
        try {
            await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
            await authorizeLearning(db, actor, projectId, 1);
            const result = await work(db);
            await db.query('COMMIT');
            return result;
        } catch (error) {
            discard = await rollbackLearningTransaction(db);
            throw error;
        } finally {
            db.release(discard);
        }
    }
}
