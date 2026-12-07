import { ServiceUnavailableException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GgufModelRuntime } from '../gguf-runtime.service';
import type { IGgufImportPolicy } from '../../../../../shared/gguf-import-policy.cjs';
import { DEFAULT_GGUF_IMPORT_POLICY } from '../../../../../shared/gguf-import-policy.cjs';
import type { IModel } from '../../model.interfaces';

const MODEL_ID = 'model-gguf-cleanup';
const ACTOR = 'admin@example.test';
const ALIAS = 'test:latest';
const LIMITS: IGgufImportPolicy = { ...DEFAULT_GGUF_IMPORT_POLICY };
const card: IModel = {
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
    dimension: null,
    fileImport: {
        uploadId: '11111111-1111-4111-8111-111111111111',
        sha256: 'a'.repeat(64),
        bytes: 1024,
        fileName: 'model.gguf',
        architecture: 'llama',
        version: 1,
    },
} as IModel;
const catalogRow = {
    id: MODEL_ID,
    name: 'GGUF test',
    descriptor: {
        model: 'test:latest',
        capability: 'chat',
        runtime: 'ollama',
        source: 'custom',
        manifestSha256: null,
        dimension: null,
        fileImport: card.fileImport,
    },
    revision: 1,
    created_at: new Date(),
    updated_at: new Date(),
    archived_at: null,
};
const intentRow = (state: 'RESERVED' | 'CREATE_SENT' | 'CREATED') => ({
    model_id: MODEL_ID,
    upload_id: '11111111-1111-4111-8111-111111111111',
    alias: ALIAS,
    file_sha256: 'a'.repeat(64),
    bytes: 1024,
    state,
    manifest_sha256: state === 'CREATED' ? 'c'.repeat(64) : null,
    limits: LIMITS,
});

interface IDb {
    intents: Array<ReturnType<typeof intentRow> | null>;
    deleted: string[];
    queries: string[];
}

function makePool(db: IDb) {
    const handle = async (sql: string, params: unknown[]): Promise<Record<string, unknown>> => {
        db.queries.push(sql);
        if (sql.includes('DELETE FROM model_gguf_runtime_intents')) {
            db.deleted.push(String(params[0]));
            if (db.intents[0] && db.intents[0].state !== 'CREATED') db.intents[0] = null;
            return { rowCount: db.deleted.length };
        }
        if (sql.includes('model_gguf_runtime_intents WHERE model_id='))
            return { rows: db.intents[0] ? [db.intents[0]] : [] };
        if (sql.includes('SELECT * FROM model_catalog WHERE id=')) return { rows: [catalogRow] };
        return { rows: [] };
    };
    return {
        query: (sql: string, params?: unknown[]) => handle(sql, params ?? []),
        connect: async () => ({
            query: (sql: string, params?: unknown[]) => handle(sql, params ?? []),
            release: vi.fn(),
        }),
    };
}

function fixture(
    options: {
        intent?: 'RESERVED' | 'CREATE_SENT' | 'CREATED' | null;
        tag?: string | null;
        tagError?: Error;
        deleteError?: Error;
    } = {},
) {
    const db: IDb = { intents: options.intent ? [intentRow(options.intent)] : [null], deleted: [], queries: [] };
    const provider = {
        tag: vi.fn(async () => {
            if (options.tagError) throw options.tagError;
            return options.tag ?? null;
        }),
        delete: vi.fn(async () => {
            if (options.deleteError) throw options.deleteError;
        }),
        version: vi.fn(async () => undefined),
        blobExists: vi.fn(async () => false),
        upload: vi.fn(async () => undefined),
        create: vi.fn(async () => undefined),
    };
    const runtime = new GgufModelRuntime(
        makePool(db) as never,
        { authorize: vi.fn(async () => undefined) } as never,
        '/tmp/gguf-cleanup-test',
        provider as never,
        async () => undefined,
        makePool(db) as never,
    );
    return { runtime, db, provider };
}

const signal = () => new AbortController().signal;

afterEach(() => {
    vi.restoreAllMocks();
});

describe('FR-602: GgufModelRuntime.cleanupPartial', () => {
    it('RESERVED без модели в Ollama — intent удалён, delete не вызывался', async () => {
        const { runtime, db, provider } = fixture({ intent: 'RESERVED', tag: null });
        await runtime.cleanupPartial(card, ACTOR, signal());
        expect(provider.tag).toHaveBeenCalledTimes(1);
        expect(provider.delete).not.toHaveBeenCalled();
        expect(db.deleted).toEqual([MODEL_ID]);
    });

    it('CREATE_SENT с моделью в Ollama — модель удалена, intent удалён', async () => {
        const { runtime, db, provider } = fixture({ intent: 'CREATE_SENT', tag: 'b'.repeat(64) });
        await runtime.cleanupPartial(card, ACTOR, signal());
        expect(provider.delete).toHaveBeenCalledTimes(1);
        expect(provider.delete.mock.calls[0][0]).toBe(ALIAS);
        expect(db.deleted).toEqual([MODEL_ID]);
    });

    it('CREATED — no-op (успех не откатывается)', async () => {
        const { runtime, db, provider } = fixture({ intent: 'CREATED', tag: 'b'.repeat(64) });
        await runtime.cleanupPartial(card, ACTOR, signal());
        expect(provider.tag).not.toHaveBeenCalled();
        expect(provider.delete).not.toHaveBeenCalled();
        expect(db.deleted).toHaveLength(0);
    });

    it('intent отсутствует — no-op', async () => {
        const { runtime, db, provider } = fixture({ intent: null });
        await runtime.cleanupPartial(card, ACTOR, signal());
        expect(provider.tag).not.toHaveBeenCalled();
        expect(db.deleted).toHaveLength(0);
    });

    it('Ollama недоступен — бросает, intent не удалён (состояние неподтверждено)', async () => {
        const { runtime, db } = fixture({
            intent: 'CREATE_SENT',
            tagError: new ServiceUnavailableException('Локальный Ollama не ответил.'),
        });
        await expect(runtime.cleanupPartial(card, ACTOR, signal())).rejects.toThrow(ServiceUnavailableException);
        expect(db.deleted).toHaveLength(0);
    });

    it('ошибка delete — бросает, intent не удалён', async () => {
        const { runtime, db } = fixture({
            intent: 'CREATE_SENT',
            tag: 'b'.repeat(64),
            deleteError: new ServiceUnavailableException('Ollama не подтвердил удаление.'),
        });
        await expect(runtime.cleanupPartial(card, ACTOR, signal())).rejects.toThrow(ServiceUnavailableException);
        expect(db.deleted).toHaveLength(0);
    });

    it('идемпотентность: повторная зачистка без intent — no-op', async () => {
        const { runtime, provider } = fixture({ intent: 'RESERVED', tag: null });
        await runtime.cleanupPartial(card, ACTOR, signal());
        await expect(runtime.cleanupPartial(card, ACTOR, signal())).resolves.toBeUndefined();
        expect(provider.delete).not.toHaveBeenCalled();
    });
});
