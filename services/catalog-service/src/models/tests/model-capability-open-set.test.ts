import { afterEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { Pool } from 'pg';
import {
    EMBEDDING_CAPABILITY,
    KNOWN_CAPABILITIES,
    isCapabilitySlug,
    type IModel,
    type TModelCapability,
} from '../model.interfaces';
import { validateModelCreate, validateModelUpdate } from '../model-validation';
import { ggufAcceptance } from '../gguf-import/gguf-import.model';
import { OllamaClient, capabilityProbe, ollamaMetadataCapability } from '../ollama-client';
import { ModelsRepository } from '../models.repository';
import { AgentToolsService } from '../../agent-tools/agent-tools.service';
import { FEATURE_FLAG_KEYS } from '../../../../shared/feature-flags.cjs';

const flagsPayload = () =>
    JSON.stringify({ flags: Object.fromEntries(FEATURE_FLAG_KEYS.map((key: string) => [key, true])) });

const SHA = 'ab'.repeat(32);
const ALIAS = `neurocenter/${SHA}:v1`;

const cap = (value: string): TModelCapability => value as TModelCapability;

const model = (capability: string, overrides: Partial<IModel> = {}): IModel => ({
    id: 'mdl-test',
    name: 'Probe model',
    description: '',
    capability: cap(capability),
    runtime: 'ollama',
    model: 'qwen3:4b',
    manifestSha256: SHA,
    dimension: null,
    source: 'custom',
    revision: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
});

describe('FR-608: открытое множество capability', () => {
    describe('slug-валидация', () => {
        it('принимает известные и произвольные slug', () => {
            for (const value of ['chat', 'embedding', 'vision', 'multimodal', 'rerank', 'audio-transcribe', 'a'])
                expect(isCapabilitySlug(value)).toBe(true);
            expect(isCapabilitySlug('Embedding!')).toBe(false);
            expect(isCapabilitySlug('123')).toBe(false);
            expect(isCapabilitySlug('Chat')).toBe(false);
            expect(isCapabilitySlug(' chat')).toBe(false);
            expect(isCapabilitySlug('chat-')).toBe(false);
            expect(isCapabilitySlug('a--b')).toBe(false);
            expect(isCapabilitySlug('-chat')).toBe(false);
            expect(isCapabilitySlug('a'.repeat(33))).toBe(false);
            expect(isCapabilitySlug('')).toBe(false);
            expect(isCapabilitySlug(42)).toBe(false);
        });

        it('KNOWN_CAPABILITIES — справочный набор из пяти значений', () => {
            expect([...KNOWN_CAPABILITIES].sort()).toEqual(['chat', 'embedding', 'multimodal', 'rerank', 'vision']);
            expect(EMBEDDING_CAPABILITY).toBe('embedding');
        });

        it('validateModelCreate принимает произвольный slug (edge 1, 2)', () => {
            const base = { name: 'Модель', description: '', model: 'qwen3:4b' };
            expect(validateModelCreate({ ...base, capability: 'rerank' }).capability).toBe('rerank');
            expect(validateModelCreate({ ...base, capability: 'audio-transcribe' }).capability).toBe(
                'audio-transcribe',
            );
        });

        it('validateModelCreate отклоняет мусорный slug (edge 3)', () => {
            const base = { name: 'Модель', description: '', model: 'qwen3:4b' };
            for (const value of ['Embedding!', '123', 'Chat', 'a'.repeat(33), ''])
                expect(() => validateModelCreate({ ...base, capability: value })).toThrow(BadRequestException);
        });

        it('device-codex принимает только chat и vision', () => {
            const base = {
                name: 'Модель',
                description: '',
                model: 'gpt-5',
                modelVersion: '1.0',
                runtime: 'device-codex' as const,
            };
            expect(() => validateModelCreate({ ...base, capability: 'chat' })).not.toThrow();
            expect(() => validateModelCreate({ ...base, capability: 'vision' })).not.toThrow();
            expect(() => validateModelCreate({ ...base, capability: 'embedding' })).toThrow(BadRequestException);
            expect(() => validateModelCreate({ ...base, capability: 'rerank' })).toThrow(BadRequestException);
        });

        it('validateModelUpdate принимает смену capability и отклоняет мусор', () => {
            expect(validateModelUpdate({ expectedRevision: 1, capability: 'rerank' })).toEqual({
                expectedRevision: 1,
                capability: 'rerank',
            });
            expect(validateModelUpdate({ expectedRevision: 1 })).toEqual({ expectedRevision: 1 });
            expect(() => validateModelUpdate({ expectedRevision: 1, capability: '123' })).toThrow(BadRequestException);
            expect(() => validateModelUpdate({ expectedRevision: 1, capability: 'Embedding!' })).toThrow(
                BadRequestException,
            );
        });
    });

    describe('ggufAcceptance (edge 7)', () => {
        it('принимает произвольный slug', () => {
            const accepted = ggufAcceptance({ name: 'Reranker', capability: 'rerank' }, 'abc123def456');
            expect(accepted.capability).toBe('rerank');
            expect(accepted.model).toBe('imported-abc123def456:v1');
        });

        it('отклоняет мусорный slug и лишние поля', () => {
            expect(() => ggufAcceptance({ name: 'X', capability: '123' }, 'abc123def456')).toThrow(
                BadRequestException,
            );
            expect(() =>
                ggufAcceptance({ name: 'X', capability: 'chat', extra: 1 }, 'abc123def456'),
            ).toThrow(BadRequestException);
        });
    });

    describe('диспетчеризация содержательной пробы', () => {
        it('capabilityProbe: embed / chat-vision / chat', () => {
            expect(capabilityProbe('embedding')).toBe('embed');
            expect(capabilityProbe('vision')).toBe('chat-vision');
            expect(capabilityProbe('multimodal')).toBe('chat-vision');
            expect(capabilityProbe('chat')).toBe('chat');
            expect(capabilityProbe('rerank')).toBe('chat');
            expect(capabilityProbe('audio-transcribe')).toBe('chat');
        });

        it('ollamaMetadataCapability: только известные slug имеют контрпункт', () => {
            expect(ollamaMetadataCapability('chat')).toBe('completion');
            expect(ollamaMetadataCapability('vision')).toBe('vision');
            expect(ollamaMetadataCapability('embedding')).toBe('embedding');
            expect(ollamaMetadataCapability('rerank')).toBeNull();
            expect(ollamaMetadataCapability('multimodal')).toBeNull();
            expect(ollamaMetadataCapability('audio-transcribe')).toBeNull();
        });
    });

    describe('содержательная проба check() (edge 4, 5, 6)', () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        const runCheck = (capability: string, showPayload: Record<string, unknown>, chatOverride?: Record<string, unknown>) => {
            const calls: Array<{ endpoint: string; body?: Record<string, unknown> }> = [];
            const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
                const urlText = String(url);
                if (urlText.includes('/internal/feature-flags/evaluated'))
                    return new Response(flagsPayload(), { status: 200 });
                const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
                const endpoint = urlText.slice(urlText.indexOf('/api/'));
                calls.push({ endpoint, body });
                let payload: Record<string, unknown>;
                if (endpoint === '/api/tags') payload = { models: [{ name: ALIAS, digest: SHA }] };
                else if (endpoint === '/api/show') payload = showPayload;
                else if (endpoint === '/api/chat') {
                    const messages = body?.messages as Array<{ images?: unknown[] }> | undefined;
                    const isVision = Array.isArray(messages) && (messages[0]?.images ?? []).length > 0;
                    payload = {
                        model: ALIAS,
                        done: true,
                        done_reason: 'stop',
                        message: {
                            role: 'assistant',
                            content: isVision ? '{"number":"42","color":"red"}' : 'OK',
                        },
                        prompt_eval_count: 3,
                        eval_count: 2,
                        ...(isVision ? {} : chatOverride),
                    };
                }
                else if (endpoint === '/api/embed')
                    payload = { model: ALIAS, embeddings: [[0.1, 0.2, 0.3], [0.2, 0.3, 0.4]] };
                else payload = {};
                return new Response(JSON.stringify(payload), { status: 200 });
            });
            // verifyInfer → requireFeaturesEnabled читает глобальный fetch.
            vi.stubGlobal('fetch', fetchMock);
            const client = new OllamaClient({ fetch: fetchMock as typeof fetch, env: { NODE_ENV: 'test' } });
            const check = () => client.check(model(capability));
            return { calls, check };
        };

        it('chat: реальный chat-turn + metadata-контрпункт completion', async () => {
            const { calls, check } = runCheck('chat', { capabilities: ['completion', 'vision'] });
            await expect(check()).resolves.toEqual({ manifestSha256: SHA, dimension: null });
            const chat = calls.find((call) => call.endpoint === '/api/chat');
            expect(chat).toBeDefined();
            expect((chat!.body!.messages as Array<{ content: string }>)[0].content).toBe('Reply with the word OK.');
        });

        it('chat: metadata без completion — отклонение', async () => {
            const { check } = runCheck('chat', { capabilities: ['embedding'] });
            await expect(check()).rejects.toThrow('Возможности модели не соответствуют');
        });

        it('embedding: реальный embed-вызов и размерность (edge 5)', async () => {
            const { calls, check } = runCheck('embedding', { capabilities: ['embedding'] });
            await expect(check()).resolves.toEqual({ manifestSha256: SHA, dimension: 3 });
            const embed = calls.find((call) => call.endpoint === '/api/embed');
            expect(embed).toBeDefined();
            expect(embed!.body!.input).toEqual(['Локальная проверка базы знаний.', 'Local knowledge test.']);
            expect(calls.some((call) => call.endpoint === '/api/chat')).toBe(false);
        });

        it('vision: chat с картинкой + metadata-контрпункт vision', async () => {
            const { calls, check } = runCheck('vision', { capabilities: ['vision'] });
            await expect(check()).resolves.toEqual({ manifestSha256: SHA, dimension: null });
            const chat = calls.find((call) => call.endpoint === '/api/chat');
            const message = (chat!.body!.messages as Array<{ images?: string[] }>)[0];
            expect(Array.isArray(message.images)).toBe(true);
            expect((message.images as string[]).every((value) => value.length > 0)).toBe(true);
        });

        it('произвольный slug (rerank): без metadata-гейта, реальный chat-turn (edge 1, 6)', async () => {
            // Ollama не знает capability 'rerank' в /api/show — это не блокирует проверку.
            const { calls, check } = runCheck('rerank', { capabilities: ['completion'] });
            await expect(check()).resolves.toEqual({ manifestSha256: SHA, dimension: null });
            expect(calls.some((call) => call.endpoint === '/api/chat')).toBe(true);
        });

        it('multimodal: metadata-гейт не применяется, chat с картинкой', async () => {
            const { calls, check } = runCheck('multimodal', { capabilities: ['completion'] });
            await expect(check()).resolves.toEqual({ manifestSha256: SHA, dimension: null });
            const chat = calls.find((call) => call.endpoint === '/api/chat');
            expect((chat!.body!.messages as Array<{ images?: string[] }>)[0].images).toBeDefined();
        });

        it('содержательность: неработающий инференс не проходит (edge 6)', async () => {
            const { check } = runCheck('rerank', { capabilities: ['completion'] }, { done: false });
            await expect(check()).rejects.toThrow();
        });
    });

    describe('update: смена capability = ревизия + security_event (edge 9)', () => {
        const currentRow = {
            id: 'mdl-1',
            name: 'Probe',
            descriptor: {
                description: 'd',
                capability: 'chat',
                runtime: 'ollama',
                model: 'qwen3:4b',
                manifestSha256: SHA,
                dimension: null,
                source: 'custom',
            },
            revision: 1,
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-01T00:00:00Z'),
            archived_at: null,
        };

        const fakePool = () => {
            const securityEvents: Array<unknown[]> = [];
            const updates: Array<{ args: unknown[] }> = [];
            const client = {
                query: async (sql: string, args?: unknown[]) => {
                    if (sql.includes('FOR UPDATE')) return { rows: [currentRow] };
                    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
                    if (sql.startsWith('SELECT 1 FROM model_catalog')) return { rows: [] };
                    if (sql.includes('SELECT MAX(revision)')) return { rows: [{ highest: 1 }] };
                    if (sql.startsWith('UPDATE model_catalog')) {
                        updates.push({ args });
                        const descriptor = JSON.parse(String(args?.[2]));
                        return {
                            rows: [{ ...currentRow, descriptor, revision: Number(args?.[3]) }],
                        };
                    }
                    if (sql.includes('INSERT INTO model_catalog_versions')) return { rowCount: 1, rows: [] };
                    if (sql.includes('INSERT INTO security_events')) {
                        securityEvents.push(args ?? []);
                        return { rowCount: 1, rows: [] };
                    }
                    return { rows: [] };
                },
                release: () => undefined,
            };
            return { pool: { connect: async () => client } as unknown as Pool, securityEvents, updates };
        };

        it('capability chat→rerank: новая ревизия, descriptor и security_event', async () => {
            const { pool, securityEvents, updates } = fakePool();
            const saved = await new ModelsRepository(pool).update(
                'mdl-1',
                { expectedRevision: 1, capability: 'rerank' },
                'actor@example.com',
            );
            expect(saved.capability).toBe('rerank');
            expect(saved.revision).toBe(2);
            expect(updates).toHaveLength(1);
            expect(JSON.parse(String(updates[0].args[2])).capability).toBe('rerank');
            expect(securityEvents).toHaveLength(1);
            expect(JSON.stringify(securityEvents[0])).toContain('model.update');
            expect(JSON.stringify(securityEvents[0])).toContain('rerank');
        });

        it('та же capability: без новой ревизии и без события', async () => {
            const { pool, securityEvents, updates } = fakePool();
            const current = await new ModelsRepository(pool).update(
                'mdl-1',
                { expectedRevision: 1, capability: 'chat' },
                'actor@example.com',
            );
            expect(current.revision).toBe(1);
            expect(updates).toHaveLength(0);
            expect(securityEvents).toHaveLength(0);
        });
    });

    describe('agent-tools publicChats: фильтр по embedding сохраняется (edge 8)', () => {
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('embedding включена; произвольные и экзотические slug — нет', async () => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(flagsPayload(), { status: 200 })));
            const claims = {
                email: 'dev@example.com',
                userRoles: ['Разработчик'],
                projects: [{ projectId: 'prj-1', projectName: 'p', role: 'Разработчик' }],
                pluginIds: [],
                skillPaths: [],
            };
            const embeddingModel = (id: string): IModel =>
                model('embedding', { id, dimension: 8, name: id });
            const cards = [
                { id: 'm-embed', archivedAt: null, capability: 'embedding' },
                { id: 'm-rerank', archivedAt: null, capability: 'rerank' },
                { id: 'm-custom', archivedAt: null, capability: 'my-embed' },
                { id: 'm-embed-unassigned', archivedAt: null, capability: 'embedding' },
            ];
            const modelsStub = {
                pool: { options: {} },
                actor: async () => ({ claims, activeRole: 'Разработчик' }),
                resolveProject: async () => undefined,
                list: async () => ({ items: cards, assignedModelIds: ['m-embed', 'm-rerank', 'm-custom'] }),
                getUsable: async (id: string) => embeddingModel(id),
            };
            const service = new AgentToolsService(modelsStub as never, {} as never, {} as never);
            const result = await service.capabilities({} as never, 'prj-1');
            expect(result.publicChats.available).toBe(true);
            expect(result.publicChats.models.map((item) => item.id)).toEqual(['m-embed']);
            expect(result.publicChats.models[0].dimension).toBe(8);
        });
    });
});
