import {
    BadRequestException,
    ConflictException,
    Injectable,
    OnApplicationShutdown,
    OnModuleInit,
} from '@nestjs/common';
import type { Request } from 'express';
import { requireLearningHuman } from '../learning/learning-access';
import { ModelsService } from '../models/models.service';
import { ModelRuntime } from '../models/model-runtime';
import { readPinnedModel } from '../models/model-history';
import { withModelUsage } from '../model-usage/model-usage.context';
import { createPool } from '../database/pool';
import { learningChunks, learningSnapshot } from '../../../shared/learning-index.cjs';
import type { ILearningIndexChunk } from '../../../shared/learning-index.cjs';
import {
    LearningIndexRepository,
    type ILearningIndexSearchResult,
    type ILearningIndexState,
} from './learning-index.repository';

export type LearningEmbedder = (texts: string[]) => Promise<number[][]>;
export interface ILearningIndexBuildResult {
    indexed: number;
    snapshot: string;
    revision: number;
}
export interface ILearningIndexStatus {
    built: boolean;
    stale: boolean;
    indexed?: ILearningIndexState;
    currentSnapshot: string;
    revision: number;
}

const EMBED_BATCH = 32;

/**
 * FR-311 (ticket 13): индексация одобренных знаний + опыта в поисковые корпуса
 * с провенансом версии (R9) и синхронизацией (протухший индекс = дефект).
 * Embedding-модель = проектная (project-embedding pin), consistency с кодом/чатами.
 */
@Injectable()
export class LearningIndexService implements OnModuleInit, OnApplicationShutdown {
    readonly pool = createPool(
        { connectionString: process.env.CATALOG_PG_URL || 'postgresql://rag:rag@localhost:5432/neurocenter' },
        'learning-index',
    );
    readonly repository = new LearningIndexRepository(this.pool);
    constructor(
        private readonly access: ModelsService,
        private readonly runtime: ModelRuntime,
    ) {}
    async onModuleInit(): Promise<void> {
        await this.access.ready();
    }
    async onApplicationShutdown(): Promise<void> {
        await this.pool.end();
    }
    private async scope(req: Request, id: string, minimum = 1) {
        requireLearningHuman(req);
        const actor = await this.access.actor(req),
            project = await this.access.resolveProject(req, id, minimum, actor);
        return { actor, projectId: project.id };
    }

    /** Актуальность: индексируется ли корпус и не протух ли. */
    async status(req: Request, id: string): Promise<ILearningIndexStatus> {
        const { actor, projectId } = await this.scope(req, id, 1),
            corpus = await this.repository.readCorpus(actor, projectId),
            indexed = await this.repository.readState(this.pool, projectId);
        return {
            built: !!indexed,
            stale: indexed ? indexed.snapshot !== corpus.snapshot : true,
            indexed: indexed ?? undefined,
            currentSnapshot: corpus.snapshot,
            revision: corpus.revision,
        };
    }

    /** Build: читать корпус → chunks → embed (проектная модель) → записать индекс + снимок. */
    async build(req: Request, id: string, embedOverride?: LearningEmbedder): Promise<ILearningIndexBuildResult> {
        const { actor, projectId } = await this.scope(req, id, 4),
            corpus = await this.repository.readCorpus(actor, projectId),
            chunks = learningChunks(corpus.knowledge, corpus.experience);
        const embed = embedOverride ?? (await this.projectEmbedder(projectId));
        if (chunks.length) await this.applyEmbeddings(chunks, embed);
        const snapshot = learningSnapshot(chunks);
        await this.repository.commitIndex(actor, projectId, chunks, snapshot, corpus.revision);
        return { indexed: chunks.length, snapshot, revision: corpus.revision };
    }

    /**
     * Системная пересинхронизация после изменения корпуса (approve/опыт).
     * Вызывается fire-and-forget из LearningService; пишет только производный
     * индекс (без learning-RBAC — мутация уже авторизована).
     */
    async reindex(projectId: string): Promise<ILearningIndexBuildResult> {
        const corpus = await this.repository.readCorpusSystem(projectId),
            chunks = learningChunks(corpus.knowledge, corpus.experience);
        const embed = await this.projectEmbedder(projectId);
        if (chunks.length) await this.applyEmbeddings(chunks, embed);
        const snapshot = learningSnapshot(chunks);
        await this.repository.commitIndexSystem(projectId, chunks, snapshot, corpus.revision);
        return { indexed: chunks.length, snapshot, revision: corpus.revision };
    }

    /** Search: stale-guard (протухший = дефект) + cosine top-k с провенансом. */
    async search(req: Request, id: string, body: unknown): Promise<ILearningIndexSearchResult> {
        const { actor, projectId } = await this.scope(req, id, 1);
        const input = (body ?? {}) as { embedding?: unknown; limit?: unknown };
        const embedding = input.embedding;
        if (
            !Array.isArray(embedding) ||
            !embedding.length ||
            embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))
        )
            throw new BadRequestException('Передайте embedding запроса (массив чисел).');
        const limit =
            typeof input.limit === 'number' && Number.isSafeInteger(input.limit) && input.limit > 0
                ? Math.min(100, input.limit)
                : 10;
        return this.repository.search(actor, projectId, embedding as number[], limit);
    }

    /**
     * Production embedder: проектная embedding-модель (project-embedding pin).
     * Consistency с кодом/чатами (FR-606): одна модель на проект.
     */
    private async projectEmbedder(projectId: string): Promise<LearningEmbedder> {
        const { rows } = await this.access.pool.query<{ model_id: string; model_pin: string; dimension: string | number }>(
            'SELECT model_id,model_pin,dimension FROM project_embedding_settings WHERE project_id=$1',
            [projectId],
        );
        const row = rows[0];
        if (!row?.model_id || !row.model_pin)
            throw new ConflictException(
                'Для индексации нужен закреплённый embedding-модель проекта (project-embedding pin, FR-606).',
            );
        const dimension = Number(row.dimension);
        if (!Number.isSafeInteger(dimension) || dimension < 1)
            throw new ConflictException('У проектной модели нет корректного размера эмбеддинга.');
        const model = await readPinnedModel(this.access.pool, row.model_id, row.model_pin);
        if (!model) throw new ConflictException('Закреплённая embedding-модель недоступна.');
        return async (texts) => {
            const result = await withModelUsage(
                {
                    purpose: 'learning',
                    projectId,
                    requiredFeatures: ['project_learning', 'model_hosting'],
                },
                () =>
                    this.runtime.infer(
                        model,
                        'embed',
                        { input: texts, truncate: false },
                        AbortSignal.timeout(105000),
                    ),
            );
            const embeddings = result.embeddings;
            if (!Array.isArray(embeddings) || embeddings.length !== texts.length)
                throw new ConflictException('Embedding-модель вернула неверное число векторов.');
            return embeddings.map((vector) => (Array.isArray(vector) ? vector.map(Number) : []));
        };
    }

    private async applyEmbeddings(chunks: ILearningIndexChunk[], embed: LearningEmbedder): Promise<void> {
        for (let start = 0; start < chunks.length; start += EMBED_BATCH) {
            const batch = chunks.slice(start, start + EMBED_BATCH);
            const vectors = await embed(batch.map((chunk) => chunk.content));
            if (vectors.length !== batch.length)
                throw new ConflictException('Embedding-модель вернула неверное число векторов.');
            batch.forEach((chunk, index) => {
                chunk.embedding = vectors[index];
            });
        }
    }
}
