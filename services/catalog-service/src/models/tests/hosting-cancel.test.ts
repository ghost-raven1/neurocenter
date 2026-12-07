import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelHostingService } from '../hosting.service';
import type { IGgufImportPolicy } from '../../../../shared/gguf-import-policy.cjs';
import { DEFAULT_GGUF_IMPORT_POLICY } from '../../../../shared/gguf-import-policy.cjs';

vi.mock('../../features/require-feature-enabled', () => ({
    requireFeaturesEnabled: vi.fn(async () => undefined),
}));

const ACTOR = 'admin@example.test';
const MODEL_ID = 'model-hosting-cancel';
const LIMITS: IGgufImportPolicy = {
    ...DEFAULT_GGUF_IMPORT_POLICY,
    checkIntervalMs: 60_000,
    uploadTimeoutMs: 30 * 60 * 1000,
};
const ggufCard = {
    id: MODEL_ID,
    name: 'GGUF test',
    model: 'test:latest',
    capability: 'chat',
    runtime: 'ollama',
    source: 'custom',
    revision: 1,
    archivedAt: null,
    manifestSha256: null,
    verificationSha256: null,
    fileImport: {
        uploadId: randomUUID(),
        sha256: 'a'.repeat(64),
        bytes: 1024,
        fileName: 'model.gguf',
        architecture: 'llama',
        version: 1,
    },
};
const bundleCard = { ...ggufCard, fileImport: null };

interface IJob {
    id: string;
    model_id: string;
    action: string;
    actor: string;
    state: string;
    stage: string;
    message: string;
    progress: number | null;
    started_at: Date;
    finished_at: Date | null;
    operation_id: string;
}
interface IDb {
    jobs: IJob[];
    operations: Array<{ operation_id: string; state: string }>;
    queries: string[];
    lockHolder: unknown;
}

function makePool(db: IDb) {
    const handle = async (client: unknown, sql: string, params: unknown[]): Promise<Record<string, unknown>> => {
        db.queries.push(sql);
        if (sql.includes('pg_try_advisory_lock')) {
            if (db.lockHolder) return { rows: [{ locked: false }] };
            db.lockHolder = client;
            return { rows: [{ locked: true }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
            if (db.lockHolder === client) db.lockHolder = undefined;
            return { rows: [] };
        }
        if (sql.includes('INSERT INTO model_hosting_jobs')) {
            const job: IJob = {
                id: randomUUID(),
                model_id: String(params[1]),
                action: String(params[2]),
                actor: String(params[3]),
                state: 'running',
                stage: 'starting',
                message: String(params[4]),
                progress: 0,
                started_at: new Date(),
                finished_at: null,
                operation_id: String(params[5]),
            };
            db.jobs.push(job);
            return { rows: [job] };
        }
        if (sql.includes('UPDATE model_hosting_jobs SET state=')) {
            const job = db.jobs.find((row) => row.id === params[0] && row.state === 'running');
            if (!job) return { rowCount: 0 };
            job.state = String(params[1]);
            job.stage = String(params[2]);
            job.message = String(params[3]).slice(0, 1000);
            job.progress = params[4] as number | null;
            if (job.state !== 'running') job.finished_at = new Date();
            return { rowCount: 1 };
        }
        if (sql.includes('INSERT INTO operations')) {
            db.operations.push({ operation_id: String(params[0]), state: 'RUNNING' });
            return { rows: [] };
        }
        if (sql.includes('UPDATE operations SET state=')) {
            const operation = db.operations.find((row) => row.operation_id === params[0]);
            if (operation) operation.state = String(params[1]);
            return { rowCount: operation ? 1 : 0 };
        }
        if (sql.includes('INSERT INTO security_events')) return { rows: [] };
        if (sql.includes("SELECT * FROM model_hosting_jobs WHERE state='running'"))
            return { rows: db.jobs.filter((row) => row.state === 'running') };
        if (sql.includes('SELECT * FROM model_hosting_jobs WHERE model_id=')) {
            const latest = [...db.jobs]
                .filter((row) => row.model_id === params[0])
                .sort((a, b) => b.started_at.valueOf() - a.started_at.valueOf())
                .pop();
            return { rows: latest ? [latest] : [] };
        }
        if (sql.includes('SELECT finished_at FROM model_hosting_jobs')) return { rows: [] };
        return { rows: [] };
    };
    const poolClient = {
        query: (sql: string, params?: unknown[]) => handle(poolClient, sql, params ?? []),
    };
    return {
        query: (sql: string, params?: unknown[]) => handle(poolClient, sql, params ?? []),
        connect: async () => {
            const client = {
                on: vi.fn(),
                removeListener: vi.fn(),
                release: vi.fn(),
                query: (sql: string, params?: unknown[]) => handle(client, sql, params ?? []),
            };
            return client;
        },
    };
}

const hangSignal = (signal: AbortSignal) =>
    new Promise<void>((_resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
/** GGUF-исполнитель (model, actor, progress, signal): висит до abort, затем бросает reason. */
const hangUntilAbort = () =>
    vi.fn((_model: unknown, _actor: string, _progress: unknown, signal: AbortSignal) => hangSignal(signal));
/** Bundle-исполнитель (model, progress, signal). */
const bundleHang = () => vi.fn((_model: unknown, _progress: unknown, signal: AbortSignal) => hangSignal(signal));

function fixture(
    options: {
        card?: Record<string, unknown>;
        cleanup?: ReturnType<typeof vi.fn>;
        prepare?: ReturnType<typeof vi.fn>;
        bundlePrepare?: ReturnType<typeof vi.fn>;
    } = {},
) {
    const card = options.card ?? ggufCard;
    const db: IDb = { jobs: [], operations: [], queries: [], lockHolder: undefined };
    const pool = makePool(db);
    const cleanupPartial = options.cleanup ?? vi.fn(async () => undefined);
    const prepare = options.prepare ?? hangUntilAbort();
    const runtime = {
        status: vi.fn(async () => ({ state: 'stopped', message: 'Остановлена', checkedAt: null })),
        stop: vi.fn(async () => undefined),
        start: vi.fn(async () => ({ manifestSha256: 'b'.repeat(64), dimension: null })),
        check: vi.fn(async () => ({ manifestSha256: 'b'.repeat(64), dimension: null })),
    };
    const models = {
        get: vi.fn(async (id: string) => (id === MODEL_ID ? card : undefined)),
        pinVerified: vi.fn(async () => undefined),
        pool,
        ready: vi.fn(async () => undefined),
    };
    const access = {
        claims: vi.fn(async () => ({
            userRoles: ['Главный админ'],
            email: ACTOR,
            projects: [],
            pluginIds: [],
            skillPaths: [],
        })),
    };
    const service = new ModelHostingService(
        models as never,
        access as never,
        runtime as never,
        undefined,
        { prepare: options.bundlePrepare ?? bundleHang() } as never,
        undefined,
        {
            limits: vi.fn(async () => LIMITS),
            prepare,
            cleanupPartial,
        } as never,
    );
    return { service, db, models, runtime, prepare, cleanupPartial, pool };
}

const job = (db: IDb): IJob | undefined =>
    [...db.jobs].sort((a, b) => b.started_at.valueOf() - a.started_at.valueOf())[0];

afterEach(() => {
    vi.restoreAllMocks();
});

describe('FR-602: hosting action cancel', () => {
    it('cancel in-flight GGUF prepare: лок снят, зачистка, receipt cancelled', async () => {
        const { service, db, prepare, cleanupPartial } = fixture();
        const started = await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        expect(started.state).toBe('busy');
        expect(prepare).toHaveBeenCalledTimes(1);

        const cancelled = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(cancelled.state).toBe('busy');

        await vi.waitFor(() => expect(job(db)?.state).toBe('cancelled'));
        const row = job(db)!;
        expect(row.stage).toBe('cancelled');
        expect(row.message).toBe('Операция отменена оператором.');
        expect(row.actor).toBe(ACTOR);
        expect(row.finished_at).toBeInstanceOf(Date);
        expect(cleanupPartial).toHaveBeenCalledTimes(1);
        expect(cleanupPartial.mock.calls[0][0]).toBe(ggufCard);
        expect(cleanupPartial.mock.calls[0][1]).toBe(ACTOR);
        expect(db.operations[0].state).toBe('CANCELLED');
        await vi.waitFor(() => expect(db.lockHolder).toBeUndefined());
        expect(db.jobs).toHaveLength(1);
    });

    it('повторный cancel — no-op (idempotent)', async () => {
        const { service, db, cleanupPartial } = fixture();
        await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        await vi.waitFor(() => expect(job(db)?.state).toBe('cancelled'));

        const again = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(again.state).not.toBe('busy');
        expect(db.jobs).toHaveLength(1);
        expect(cleanupPartial).toHaveBeenCalledTimes(1);
        expect(job(db)?.state).toBe('cancelled');
    });

    it('cancel повторным, пока первый ещё выполняется — busy без двойного abort', async () => {
        let releaseCleanup: () => void = () => undefined;
        const cleanupPartial = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    releaseCleanup = resolve;
                }),
        );
        const { service, db } = fixture({ cleanup: cleanupPartial });
        await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        const first = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(first.state).toBe('busy');
        // Зачистка ещё выполняется: живой job, повторный cancel — busy (abort идемпотентен).
        const second = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(second.state).toBe('busy');
        releaseCleanup();
        await vi.waitFor(() => expect(job(db)?.state).toBe('cancelled'));
        expect(cleanupPartial).toHaveBeenCalledTimes(1);
    });

    it('cancel завершённого prepare — no-op (успех не откатывается)', async () => {
        const { service, db, cleanupPartial } = fixture();
        db.jobs.push({
            id: randomUUID(),
            model_id: MODEL_ID,
            action: 'start',
            actor: ACTOR,
            state: 'completed',
            stage: 'completed',
            message: 'Проверка модели пройдена.',
            progress: 100,
            started_at: new Date(Date.now() - 60_000),
            finished_at: new Date(Date.now() - 30_000),
            operation_id: 'op-model-' + randomUUID(),
        });
        const value = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(value.state).not.toBe('busy');
        expect(db.jobs).toHaveLength(1);
        expect(db.jobs[0].state).toBe('completed');
        expect(cleanupPartial).not.toHaveBeenCalled();
    });

    it('cancel без in-flight действия — no-op, job не создаётся', async () => {
        const { service, db } = fixture();
        const value = await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        expect(value.state).not.toBe('busy');
        expect(db.jobs).toHaveLength(0);
        expect(db.operations).toHaveLength(0);
    });

    it('cancel in-flight start (bundle, без GGUF) — cancelled без cleanup', async () => {
        const { service, db, cleanupPartial } = fixture({ card: bundleCard });
        await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        await vi.waitFor(() => expect(job(db)?.state).toBe('cancelled'));
        expect(cleanupPartial).not.toHaveBeenCalled();
    });

    it('сбой зачистки — receipt failed, не cancelled (состояние неподтверждено)', async () => {
        const failing = vi.fn(async () => {
            throw new Error('Ollama не ответил');
        });
        const { service, db } = fixture({ cleanup: failing });
        await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        await vi.waitFor(() => expect(job(db)?.state).not.toBe('running'));
        expect(job(db)?.state).toBe('failed');
        expect(job(db)?.message).toContain('не подтверждено');
    });

    it('recovery (interruptStale) не деградирует: чужой running-job закрыт, новое действие работает', async () => {
        const proof = vi.fn(async () => ({ manifestSha256: 'c'.repeat(64), alias: 'test:latest' }));
        const { service, db } = fixture({ prepare: proof });
        db.jobs.push({
            id: randomUUID(),
            model_id: MODEL_ID,
            action: 'start',
            actor: 'other@example.test',
            state: 'running',
            stage: 'gguf-blob',
            message: 'Висячая операция',
            progress: 20,
            started_at: new Date(Date.now() - 600_000),
            finished_at: null,
            operation_id: 'op-model-' + randomUUID(),
        });
        const value = await service.control(MODEL_ID, { action: 'check', expectedRevision: 1 }, ACTOR);
        expect(value.state).toBe('busy');
        await vi.waitFor(() => expect(job(db)?.state).toBe('completed'));
        const stale = db.jobs.find((row) => row.action === 'start');
        expect(stale?.state).toBe('failed');
        expect(stale?.stage).toBe('interrupted');
    });

    it('start/stop/check не деградируют', async () => {
        const proof = vi.fn(async () => ({ manifestSha256: 'c'.repeat(64), alias: 'test:latest' }));
        const { service, db, runtime, prepare } = fixture({ prepare: proof });
        const checked = await service.control(MODEL_ID, { action: 'check', expectedRevision: 1 }, ACTOR);
        expect(checked.state).toBe('busy');
        await vi.waitFor(() => expect(job(db)?.state).toBe('completed'));
        expect(runtime.check).toHaveBeenCalledTimes(1);
        expect(job(db)?.message).toBe('Проверка модели пройдена.');

        const stopped = await service.control(MODEL_ID, { action: 'stop', expectedRevision: 1 }, ACTOR);
        expect(stopped.state).toBe('busy');
        await vi.waitFor(() => expect(db.jobs.filter((row) => row.state === 'completed')).toHaveLength(2));
        expect(prepare).toHaveBeenCalledTimes(2);
        expect(prepare.mock.calls[0][4]).toBe(false);
        expect(prepare.mock.calls[1][4]).toBe(false);
        expect(runtime.stop).toHaveBeenCalledTimes(1);
        expect(job(db)?.message).toBe('Модель выгружена из памяти. Веса сохранены.');
    });

    it('cancel не требует включённой функции model_hosting (как stop)', async () => {
        const { requireFeaturesEnabled } = await import('../../features/require-feature-enabled');
        const { service, db } = fixture();
        await service.control(MODEL_ID, { action: 'start', expectedRevision: 1 }, ACTOR);
        const callsBefore = vi.mocked(requireFeaturesEnabled).mock.calls.length;
        await service.control(MODEL_ID, { action: 'cancel', expectedRevision: 1 }, ACTOR);
        await vi.waitFor(() => expect(job(db)?.state).toBe('cancelled'));
        expect(vi.mocked(requireFeaturesEnabled).mock.calls.length).toBe(callsBefore);
    });
});
