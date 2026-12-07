import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { ProjectTemplateService } from '../project-template.service';
import { EMPTY_TEMPLATE_CONTENT, parseTemplateContent, templateVersionSha } from '../project-template.validation';

const TPL_ID = '11111111-2222-4333-8444-555555555555';
const REQ1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const REQ2 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const REQ3 = 'cccccccc-dddd-4eee-8fff-999999999999';
const AGENT_ID = 'agent-ref-1';
const MODEL_ID = 'mdl-ref-1';
const ADMIN = { email: 'admin@example.com', activeRole: 'Главный админ' };
const DEV = { email: 'dev@example.com', activeRole: 'Разработчик' };

/** Ссылки, существующие в «каталогах» fake-пула. */
const KNOWN_REFS = new Set(['agent:agent-ref-1', 'model:mdl-ref-1', 'knowledge:prj-1/ceph-rgw-pools/2']);

interface FixtureState {
    head: {
        id: string;
        key: string;
        head_version: number;
        archived_at: Date | null;
        created_by: string;
        created_at: Date;
        updated_at: Date;
    };
    versions: Array<Record<string, unknown>>;
    requests: Map<string, { request_hash: string; result: unknown }>;
    securityEvents: Array<unknown[]>;
    refChecks: Array<[string, unknown[]]>;
    insertTemplateCalls: number;
    insertVersionCalls: number;
}

const content = {
    catalog: { agentIds: [AGENT_ID], skillIds: [], modelIds: [MODEL_ID] },
    knowledge: [{ projectId: 'prj-1', key: 'ceph-rgw-pools', version: 2 }],
    roles: { creator: 'Админ проекта', invited: 'Разработчик' },
};

const sha = templateVersionSha(content);

const makePool = (state: FixtureState): Pool => {
    const dispatch = async (sql: string, args?: unknown[]) => {
        if (
            sql.includes('BEGIN') ||
            sql.includes('COMMIT') ||
            sql.includes('ROLLBACK') ||
            sql.includes('pg_advisory_xact_lock')
        )
            return { rows: [] };
        if (sql.includes('SELECT request_hash,result FROM project_template_requests'))
            return { rows: [state.requests.get(String(args?.[0]) + ':' + String(args?.[1])) ?? null].filter(Boolean) };
        if (sql.includes('INSERT INTO project_template_requests')) {
            state.requests.set(String(args?.[0]) + ':' + String(args?.[1]), {
                request_hash: String(args?.[2]),
                result: JSON.parse(String(args?.[3])),
            });
            return { rows: [] };
        }
        state.refChecks.push([sql, args ?? []]);
        if (sql.includes('SELECT 1 FROM agent_catalog'))
            return {
                rows: KNOWN_REFS.has('agent:' + String(args?.[0])) ? [{}] : [],
                rowCount: KNOWN_REFS.has('agent:' + String(args?.[0])) ? 1 : 0,
            };
        if (sql.includes('SELECT 1 FROM ai_plugins')) return { rows: [], rowCount: 0 };
        if (sql.includes('SELECT 1 FROM model_catalog'))
            return {
                rows: KNOWN_REFS.has('model:' + String(args?.[0])) ? [{}] : [],
                rowCount: KNOWN_REFS.has('model:' + String(args?.[0])) ? 1 : 0,
            };
        if (sql.includes('SELECT 1 FROM project_learning_candidates'))
            return {
                rows: KNOWN_REFS.has(`knowledge:${args?.[0]}/${args?.[1]}/${args?.[2]}`) ? [{}] : [],
                rowCount: KNOWN_REFS.has(`knowledge:${args?.[0]}/${args?.[1]}/${args?.[2]}`) ? 1 : 0,
            };
        if (sql.includes('INSERT INTO project_templates')) {
            state.insertTemplateCalls += 1;
            state.head.key = String(args?.[1]);
            state.head.created_by = String(args?.[2]);
            state.head.head_version = 1;
            return { rows: [state.head] };
        }
        if (sql.includes('INSERT INTO project_template_versions')) {
            state.insertVersionCalls += 1;
            // create: VALUES($1,1,...) — 7 аргументов, версия литерал; saveVersion: 8 аргументов, версия в args[1]
            const versioned = typeof args?.[1] === 'number';
            state.versions.push({
                template_id: args?.[0],
                version: versioned ? Number(args?.[1]) : 1,
                catalog: JSON.parse(String(versioned ? args?.[2] : args?.[1])),
                knowledge: JSON.parse(String(versioned ? args?.[3] : args?.[2])),
                roles: JSON.parse(String(versioned ? args?.[4] : args?.[3])),
                sha256: String(versioned ? args?.[5] : args?.[4]),
                request_key: String(versioned ? args?.[6] : args?.[5]),
                created_by: String(versioned ? args?.[7] : args?.[6]),
                created_at: new Date('2026-12-07T00:00:00Z'),
            });
            return { rows: [] };
        }
        if (sql.includes('UPDATE project_templates SET head_version')) {
            state.head.head_version = Number(args?.[1]);
            return { rows: [state.head] };
        }
        if (sql.includes('UPDATE project_templates SET archived_at')) {
            state.head.archived_at = new Date('2026-12-07T00:00:00Z');
            return { rows: [state.head] };
        }
        if (sql.includes('SELECT * FROM project_templates WHERE id')) return { rows: [state.head] };
        if (sql.includes('SELECT * FROM project_template_versions WHERE template_id')) {
            const row = state.versions.find((item) => item.version === state.head.head_version);
            return { rows: row ? [row] : [] };
        }
        if (sql.includes('SELECT version FROM project_template_versions'))
            return { rows: state.versions.map((item) => ({ version: item.version })) };
        if (sql.includes('INSERT INTO security_events')) {
            state.securityEvents.push(args ?? []);
            return { rowCount: 1, rows: [] };
        }
        throw new Error('непредвиденный SQL: ' + sql.slice(0, 80));
    };
    const client = { query: dispatch, release: () => undefined };
    return { connect: async () => client, query: dispatch } as unknown as Pool;
};

const newState = (): FixtureState => ({
    head: {
        id: TPL_ID,
        key: 'acme',
        head_version: 0,
        archived_at: null,
        created_by: ADMIN.email,
        created_at: new Date('2026-12-07T00:00:00Z'),
        updated_at: new Date('2026-12-07T00:00:00Z'),
    },
    versions: [],
    requests: new Map(),
    securityEvents: [],
    refChecks: [],
    insertTemplateCalls: 0,
    insertVersionCalls: 0,
});

const makeService = (state: FixtureState, userRoles: string[] = ['Главный админ']) =>
    new ProjectTemplateService(makePool(state), async (email: string) => ({
        email,
        userRoles,
        projects: [],
        pluginIds: [],
        skillPaths: [],
    }));

describe('FR-102: шаблон проекта — schema + API', () => {
    it('edge 1: create (main-admin) — v1 + head + SHA + security_event', async () => {
        const state = newState();
        const service = makeService(state);
        const result = await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        expect(result.id).toBe(TPL_ID);
        expect(result.key).toBe('acme');
        expect(result.headVersion).toBe(1);
        expect(result.versions).toEqual([1]);
        expect(result.head.sha256).toBe(sha);
        expect(state.insertTemplateCalls).toBe(1);
        expect(state.insertVersionCalls).toBe(1);
        expect(state.securityEvents).toHaveLength(1);
        expect(JSON.stringify(state.securityEvents[0])).toContain('template.create');
        expect(JSON.stringify(state.securityEvents[0])).toContain(sha);
    });

    it('edge 9: шаблон без знаний/ролей допустим, SHA детерминирован', async () => {
        const state = newState();
        const service = makeService(state);
        const result = await service.create(ADMIN, { key: 'catalog-only', requestKey: REQ1, catalog: content.catalog });
        const expectedSha = templateVersionSha({
            catalog: content.catalog,
            knowledge: [],
            roles: {},
        });
        expect(result.head.sha256).toBe(expectedSha);
        expect(result.head.knowledge).toEqual([]);
        expect(result.head.roles).toEqual({});
    });

    it('SHA: canonical-JSON — порядок ключей и полей не влияет', () => {
        const flipped = parseTemplateContent({
            roles: { invited: 'Разработчик', creator: 'Админ проекта' },
            catalog: { modelIds: [MODEL_ID], agentIds: [AGENT_ID] },
            knowledge: [{ version: 2, key: 'ceph-rgw-pools', projectId: 'prj-1' }],
        });
        expect(flipped).toEqual(content);
        expect(templateVersionSha(flipped)).toBe(sha);
        expect(templateVersionSha(EMPTY_TEMPLATE_CONTENT)).not.toBe(sha);
    });

    it('edge 2: save-version — новая версия, head сдвинут (CAS), новый SHA', async () => {
        const state = newState();
        const service = makeService(state);
        await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        const second = { ...content, roles: { creator: 'Админ проекта' } };
        const result = await service.saveVersion(ADMIN, TPL_ID, { expectedVersion: 1, requestKey: REQ2, ...second });
        expect(result.headVersion).toBe(2);
        expect(result.versions).toEqual([1, 2]);
        expect(result.head.version).toBe(2);
        expect(result.head.sha256).not.toBe(sha);
        expect(result.head.sha256).toBe(templateVersionSha(second));
        expect(state.insertVersionCalls).toBe(2);
        expect(state.securityEvents.map((row) => JSON.stringify(row))).toHaveLength(2);
        expect(JSON.stringify(state.securityEvents[1])).toContain('template.version');
    });

    it('edge 3: CAS-конфликт — устаревший expectedVersion → ConflictException', async () => {
        const state = newState();
        const service = makeService(state);
        await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        await service.saveVersion(ADMIN, TPL_ID, { expectedVersion: 1, requestKey: REQ2, ...content });
        await expect(
            service.saveVersion(ADMIN, TPL_ID, { expectedVersion: 1, requestKey: REQ3, ...content }),
        ).rejects.toThrow(ConflictException);
    });

    it('edge 4: level<4 → 403 Forbidden (create и save-version)', async () => {
        const state = newState();
        const service = makeService(state, ['Разработчик']);
        await expect(service.create(DEV, { key: 'acme', requestKey: REQ1, ...content })).rejects.toThrow(
            ForbiddenException,
        );
        await expect(
            service.saveVersion(DEV, TPL_ID, { expectedVersion: 1, requestKey: REQ1, ...content }),
        ).rejects.toThrow(ForbiddenException);
        expect(state.insertTemplateCalls).toBe(0);
        // активная роль не «Главный админ» даже при наличии роли в userRoles
        const service2 = makeService(state, ['Главный админ']);
        await expect(
            service2.saveVersion({ email: 'admin@example.com', activeRole: 'Разработчик' }, TPL_ID, {
                expectedVersion: 1,
                requestKey: REQ1,
                ...content,
            }),
        ).rejects.toThrow(ForbiddenException);
    });

    it('edge 5: archive необратим — archived, повтор → Conflict, версии запрещены', async () => {
        const state = newState();
        const service = makeService(state);
        await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        const archived = await service.archive(ADMIN, TPL_ID, { requestKey: REQ2 });
        expect(archived.archivedAt).not.toBeNull();
        expect(JSON.stringify(state.securityEvents.at(-1))).toContain('template.archive');
        await expect(service.archive(ADMIN, TPL_ID, { requestKey: REQ3 })).rejects.toThrow(ConflictException);
        await expect(
            service.saveVersion(ADMIN, TPL_ID, { expectedVersion: 1, requestKey: REQ3, ...content }),
        ).rejects.toThrow(ConflictException);
    });

    it('edge 6: повторный create с тем же request_key — no-op (AD-D5)', async () => {
        const state = newState();
        const service = makeService(state);
        const first = await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        const second = await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        expect(second).toEqual(first);
        expect(state.insertTemplateCalls).toBe(1);
        expect(state.insertVersionCalls).toBe(1);
        expect(state.securityEvents).toHaveLength(1);
        // тот же request_key с другим содержимым — конфликт
        await expect(
            service.create(ADMIN, { key: 'acme', requestKey: REQ1, roles: { creator: 'Наблюдатель' } }),
        ).rejects.toThrow(ConflictException);
    });

    it('edge 7: невалидные ссылки (удалённые agent/model/знание) → 404 actionable', async () => {
        const state = newState();
        const service = makeService(state);
        const broken = {
            ...content,
            catalog: { ...content.catalog, agentIds: ['ghost-agent'], modelIds: [MODEL_ID] },
            knowledge: [...content.knowledge, { projectId: 'prj-gone', key: 'lost', version: 1 }],
        };
        await expect(service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...broken })).rejects.toMatchObject({
            name: NotFoundException.name,
        });
        await expect(service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...broken })).rejects.toThrow(
            /ghost-agent/,
        );
        expect(state.insertTemplateCalls).toBe(0);
        // skill-ссылка на неплагин-актив тоже не проходит
        await expect(
            service.create(ADMIN, {
                key: 'acme',
                requestKey: REQ1,
                ...content,
                catalog: { ...content.catalog, skillIds: ['ghost-skill'] },
            }),
        ).rejects.toThrow(/ghost-skill/);
    });

    it('edge 8: get — head указывает на последнюю версию, версии в перечне', async () => {
        const state = newState();
        const service = makeService(state);
        await service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content });
        await service.saveVersion(ADMIN, TPL_ID, { expectedVersion: 1, requestKey: REQ2, ...content });
        const detail = await service.get(ADMIN, TPL_ID);
        expect(detail.headVersion).toBe(2);
        expect(detail.head.version).toBe(2);
        expect(detail.versions).toEqual([1, 2]);
    });

    it('валидация входа: key, requestKey, roles, лишние поля', async () => {
        const state = newState();
        const service = makeService(state);
        await expect(service.create(ADMIN, { key: 'ACME', requestKey: REQ1, ...content })).rejects.toThrow(
            BadRequestException,
        );
        await expect(service.create(ADMIN, { key: 'acme', requestKey: 'not-a-uuid', ...content })).rejects.toThrow(
            BadRequestException,
        );
        await expect(
            service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content, roles: { creator: 'Супергерой' } }),
        ).rejects.toThrow(BadRequestException);
        await expect(service.create(ADMIN, { key: 'acme', requestKey: REQ1, ...content, extra: true })).rejects.toThrow(
            BadRequestException,
        );
        await expect(service.get(ADMIN, 'not-a-uuid')).rejects.toThrow(BadRequestException);
    });

    it('get неизвестного шаблона → 404', async () => {
        const state = newState();
        const service = makeService(state);
        // пустой state: head_version=0, шаблона нет
        const emptyPool: Pool = {
            connect: async () => ({ query: async () => ({ rows: [] }), release: () => undefined }),
            query: async () => ({ rows: [] }),
        } as unknown as Pool;
        const other = new ProjectTemplateService(emptyPool, async (email: string) => ({
            email,
            userRoles: ['Главный админ'],
            projects: [],
            pluginIds: [],
            skillPaths: [],
        }));
        await expect(other.get(ADMIN, '99999999-8888-4777-8666-555544443333')).rejects.toThrow(NotFoundException);
        void state;
    });
});
