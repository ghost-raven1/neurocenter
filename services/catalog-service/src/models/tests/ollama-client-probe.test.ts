import { describe, expect, it } from 'vitest';
import type { IModel } from '../model.interfaces';
import { OllamaClient } from '../ollama-client';

const SHA = 'a'.repeat(64);
const ALIAS = `neurocenter/${SHA}:v1`;

const baseModel = (capability: string): IModel => ({
    id: 'model-test',
    name: 'M',
    description: '',
    capability,
    runtime: 'ollama',
    model: 'qwen3:8b',
    manifestSha256: SHA,
    dimension: null,
    source: 'custom',
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
});

/** OllamaClient с подменённым fetch: /api/tags → вес, /api/show → capabilities. */
function clientWith(showCapabilities: string[]): OllamaClient {
    const fetchMock = (async (url: string, _init?: RequestInit) => {
        const u = String(url);
        const payload = u.includes('/api/tags')
            ? { models: [{ name: ALIAS, digest: SHA }] }
            : { capabilities: showCapabilities };
        const body = (async function* () {
            yield Buffer.from(JSON.stringify(payload));
        })();
        return { ok: true, status: 200, body, cancel: () => Promise.resolve() } as unknown as Response;
    }) as typeof globalThis.fetch;
    return new OllamaClient({ fetch: fetchMock, env: {} });
}

describe('FR-608: содержательная проба capability (ollama-client.check)', () => {
    it('non-probeable capability (rerank) не в /api/show → «не подтверждена», НЕ провал модели', async () => {
        const result = await clientWith(['completion']).check(baseModel('rerank'));
        expect(result.capabilityConfirmed).toBe(false);
        expect(result.manifestSha256).toBe(SHA);
        expect(result.dimension).toBeNull();
    });
    it('non-probeable capability (rerank) в /api/show → подтверждена runtime', async () => {
        const result = await clientWith(['completion', 'rerank']).check(baseModel('rerank'));
        expect(result.capabilityConfirmed).toBe(true);
        expect(result.manifestSha256).toBe(SHA);
    });
    it('exotic slug (audio-transcribe) без подтверждения → не подтверждена, не падает', async () => {
        const result = await clientWith(['completion']).check(baseModel('audio-transcribe'));
        expect(result.capabilityConfirmed).toBe(false);
        expect(result.dimension).toBeNull();
    });
    it('probeable capability (chat) без required → hard-fail (regression: содержательная проба обязательна)', async () => {
        await expect(clientWith([]).check(baseModel('chat'))).rejects.toThrow(
            'Возможности модели не соответствуют карточке каталога.',
        );
    });
});
