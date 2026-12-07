import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { SnapshotService } from '../snapshot.service';
import { fitRestoreName } from '../snapshot-commands';
import { snapshotHash } from '../snapshot-repository';
import { snapshotManifestHash } from '../../../../shared/project-snapshot.cjs';

/**
 * FR-104: restore a verified snapshot as a NEW project.
 *
 * Фейк пула отвечает на точные SQL оркестрации (phase-1 reads, command-транзакция,
 * двухфазная зачистка). Физическое хранилище/сигнер/каталог — фейки; приёмка на
 * реальной БД — отдельно (паттерн snapshot-gc-fallback).
 */
const SRC_PROJECT = 'prj-source-0001';
const SRC_SNAPSHOT = 'a1b2c3d4-0000-4000-8000-000000000001';
const ACTOR_EMAIL = 'operator@example.test';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const MANIFEST = {
    format: 'neurocenter.lancedb-snapshot',
    schemaVersion: 1,
    sdkVersion: '0.29.0',
    tables: [{ name: 'knowledge', version: 3, rows: 10, schemaSha256: 'c'.repeat(64) }],
    files: [
        { path: 'knowledge.lance/data/0.lance', size: 11, sha256: SHA_A, chunks: [{ sha256: SHA_A, size: 11 }] },
        { path: 'knowledge.lance/data/1.lance', size: 12, sha256: SHA_B, chunks: [{ sha256: SHA_B, size: 12 }] },
    ],
};

interface IState {
    projectName: string;
    headId: string | null;
    headRevision: number;
    account: { is_main_admin: boolean; enabled: boolean } | null;
    memberRoles: string[];
    row: Record<string, unknown> | null;
    refs: string[];
    cancelled: boolean;
    previous: { request_hash: string; result: string } | null;
    nameTaken: boolean;
    blobsPresent: number;
    calls: string[];
    copied: Array<[string, string]>;
    removed: Array<[string, string]>;
    deletedBlobs: string[];
    projectInserts: unknown[][];
    snapshotInserts: unknown[][];
    refInserts: unknown[][];
    headUpdates: unknown[][];
    securityEvents: unknown[][];
    commandInserts: unknown[][];
}

function makeState(overrides: Partial<IState> = {}): IState {
    return {
        projectName: 'Исходный проект',
        headId: null,
        headRevision: 0,
        account: { is_main_admin: true, enabled: true },
        memberRoles: [],
        row: {
            id: SRC_SNAPSHOT,
            project_id: SRC_PROJECT,
            email: 'publisher@example.test',
            role: 'Главный админ',
            device_id: '11111111-1111-4111-8111-111111111111',
            binding_id: 'e'.repeat(64),
            parent_id: null,
            expected_head_id: null,
            expected_head_revision: 0,
            status: 'VERIFIED',
            manifest: MANIFEST,
            manifest_sha256: snapshotManifestHash(MANIFEST),
            signature: { algorithm: 'Ed25519', keyId: 'k', publicKey: 'pem', value: 'sig' },
            total_bytes: '23',
            job_id: null,
            upload_completed_at: new Date(),
            created_at: new Date(),
            verified_at: new Date(),
            error: null,
        },
        refs: [SHA_A, SHA_B],
        cancelled: false,
        previous: null,
        nameTaken: false,
        blobsPresent: 2,
        calls: [],
        copied: [],
        removed: [],
        deletedBlobs: [],
        projectInserts: [],
        snapshotInserts: [],
        refInserts: [],
        headUpdates: [],
        securityEvents: [],
        commandInserts: [],
        ...overrides,
    };
}

function dispatch(state: IState, sql: string, params: unknown[]) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    state.calls.push(q);
    const rows = (list: unknown[]) => ({ rows: list, rowCount: list.length });
    const projectRow = { id: SRC_PROJECT, name: state.projectName, head_snapshot_id: state.headId, head_revision: state.headRevision };
    switch (q) {
        case 'SELECT * FROM projects WHERE id=$1':
        case 'SELECT * FROM projects WHERE id=$1 FOR UPDATE':
            return rows([projectRow]);
        case 'SELECT * FROM project_snapshots WHERE project_id=$1 AND id=$2':
        case 'SELECT * FROM project_snapshots WHERE project_id=$1 AND id=$2 FOR UPDATE':
            return rows(state.row ? [state.row] : []);
        case 'SELECT 1 FROM project_snapshot_cancelled_commands WHERE email=$1 AND request_key=$2':
            return rows(state.cancelled ? [{}] : []);
        case 'SELECT request_hash,result FROM project_snapshot_commands WHERE email=$1 AND request_key=$2':
            return rows(state.previous ? [state.previous] : []);
        case 'SELECT sha256 FROM project_snapshot_blob_refs WHERE snapshot_id=$1 ORDER BY sha256':
            return rows(state.refs.map((sha256) => ({ sha256 })));
        case 'SELECT is_main_admin,enabled FROM platform_users WHERE email=$1':
        case 'SELECT is_main_admin,enabled FROM platform_users WHERE email=$1 FOR SHARE':
            return rows(state.account ? [state.account] : []);
        case 'SELECT role FROM project_members WHERE project_id=$1 AND lower(principal_name)=$2':
        case 'SELECT role FROM project_members WHERE project_id=$1 AND lower(principal_name)=$2 FOR SHARE':
            return rows(state.memberRoles.map((role) => ({ role })));
        case 'BEGIN':
        case 'COMMIT':
        case 'ROLLBACK':
        case "SELECT pg_advisory_xact_lock_shared(hashtextextended('neurocenter:snapshot-signing-identity',0))":
        case 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))':
            return rows([]);
        case 'SELECT count(*)::int AS n FROM project_snapshot_blobs WHERE project_id=$1 AND sha256 = ANY($2::text[])':
            return rows([{ n: state.blobsPresent }]);
        case "UPDATE project_snapshot_blobs SET state='DELETING' WHERE project_id=$1 AND state='LIVE' RETURNING sha256,bytes,storage_id,version_id":
            return rows(
                state.copied
                    .filter(([project]) => project === params[0])
                    .map(([, sha]) => ({ sha256: sha, bytes: '11', storage_id: 'local', version_id: null })),
            );
    }
    if (q.startsWith('INSERT INTO projects(')) {
        state.projectInserts.push(params);
        return state.nameTaken ? rows([]) : rows([{ id: params[0] }]);
    }
    if (q.startsWith('INSERT INTO project_snapshots(')) {
        state.snapshotInserts.push(params);
        return rows([]);
    }
    if (q.startsWith('INSERT INTO project_snapshot_blob_refs(')) {
        state.refInserts.push(params);
        return rows([]);
    }
    if (q.startsWith('UPDATE projects SET head_snapshot_id=')) {
        state.headUpdates.push(params);
        return rows([]);
    }
    if (q.startsWith('INSERT INTO security_events(')) {
        state.securityEvents.push(params);
        return rows([]);
    }
    if (q.startsWith('INSERT INTO project_snapshot_commands(')) {
        state.commandInserts.push(params);
        return rows([]);
    }
    if (q.startsWith('DELETE FROM project_snapshot_blobs WHERE project_id=$1 AND sha256=$2')) {
        state.deletedBlobs.push(String(params[1]));
        return rows([]);
    }
    throw new Error('Непредвиденный SQL restore: ' + q);
}

function makeFakePool(state: IState) {
    const query = vi.fn(async (sql: string, params?: unknown[]) => dispatch(state, sql, params ?? []));
    const connect = vi.fn(async () => {
        let open = true;
        return {
            query: vi.fn(async (sql: string, params?: unknown[]) => {
                if (!open) throw new Error('Клиент уже отпущен.');
                return dispatch(state, sql, params ?? []);
            }),
            release: vi.fn(() => {
                open = false;
            }),
        };
    });
    return { query, connect, end: vi.fn(async () => undefined) };
}

function makeFakeStorage(state: IState) {
    return {
        storageId: 'local',
        read: vi.fn(async (_project: string, sha: string) => {
            if (!state.refs.includes(sha)) throw new Error('Блок не найден: ' + sha);
            return Buffer.from('bytes-' + sha);
        }),
        put: vi.fn(async (project: string, sha: string, bytes: Buffer) => {
            if (!bytes.length) throw new Error('Пустой блок.');
            state.copied.push([project, sha]);
        }),
        remove: vi.fn(async (project: string, sha: string) => {
            state.removed.push([project, sha]);
        }),
    };
}

function build(state: IState) {
    const catalog = { assignSystemAssets: vi.fn(async () => undefined) };
    const service = new SnapshotService(catalog as never, {} as never, {} as never);
    const realPool = service.pool;
    const fakePool = makeFakePool(state);
    (service as unknown as Record<string, unknown>).pool = fakePool;
    (service.repository as unknown as Record<string, unknown>).pool = fakePool;
    (service as unknown as Record<string, unknown>).store = makeFakeStorage(state);
    const signer = {
        verify: vi.fn(async () => undefined),
        signature: vi.fn(async () => ({ algorithm: 'Ed25519', keyId: 'k', publicKey: 'pem', value: 'sig' })),
    };
    (service as unknown as Record<string, unknown>).signer = signer;
    // Commands держат собственный референс на signer (конструктор) — меняем и там.
    (service.commands as unknown as Record<string, unknown>).signer = signer;
    return { service, realPool, fakePool, catalog, signer };
}

function makeReq(activeRole = 'Главный админ') {
    return {
        headers: {
            'x-neurocenter-internal': process.env.NEUROCENTER_INTERNAL_TOKEN,
            'x-bridge-actor': encodeURIComponent(JSON.stringify({ email: ACTOR_EMAIL, activeRole })),
        },
    } as never;
}

const body = {
    requestKey: '22222222-2222-4222-8222-222222222222',
    expectedHeadId: null,
    expectedHeadRevision: 0,
};

describe('SnapshotService.restoreAsProject (FR-104: snapshot -> new project)', () => {
    let state: IState;
    let fixture: ReturnType<typeof build> | undefined;

    beforeEach(() => {
        process.env.NEUROCENTER_INTERNAL_TOKEN = 'test-internal-token-0123456789';
        state = makeState();
        vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fixture?.realPool.end();
        fixture = undefined;
        vi.restoreAllMocks();
    });

    it('верифицированный снимок: новый проект + данные в его namespace + квитанция + head + audit', async () => {
        fixture = build(state);
        const result = await fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body);
        expect(result.projectId).toMatch(/^prj-/);
        expect(result.projectName).toBe('Исходный проект (восстановлен)');
        expect(result.snapshotId).toMatch(/^[0-9a-f-]{36}$/);
        expect(result.source).toEqual({
            projectId: SRC_PROJECT,
            snapshotId: SRC_SNAPSHOT,
            manifestSha256: state.row!.manifest_sha256,
            sdkVersion: '0.29.0',
        });
        expect(result.headRevision).toBe(1);
        // Данные: оба блока прочитаны из исходного и записаны в namespace нового проекта.
        expect(state.copied).toEqual([
            [result.projectId, SHA_A],
            [result.projectId, SHA_B],
        ]);
        // Сущности: проект + переподписанный снимок + refs + head + audit + идемпотентная квитанция.
        expect(state.projectInserts.length).toBe(1);
        expect(state.projectInserts[0][1]).toBe('Исходный проект (восстановлен)');
        expect(state.snapshotInserts.length).toBe(1);
        const [newSnapshotId, newProjectId] = state.snapshotInserts[0];
        expect(newProjectId).toBe(result.projectId);
        expect(newSnapshotId).toBe(result.snapshotId);
        // parent_id = исходный снимок (провенанс) + опись/подпись перенесены.
        expect(state.snapshotInserts[0][8]).toBe(SRC_SNAPSHOT);
        expect(state.snapshotInserts[0][12]).toBe(state.row!.manifest_sha256);
        expect(state.refInserts.length).toBe(1);
        expect(state.refInserts[0]).toEqual([result.snapshotId, result.projectId, SRC_SNAPSHOT]);
        expect(state.headUpdates.length).toBe(1);
        expect(state.headUpdates[0][0]).toBe(result.projectId);
        expect(state.headUpdates[0][1]).toBe(result.snapshotId);
        expect(state.headUpdates[0][3]).toBe(ACTOR_EMAIL);
        expect(state.securityEvents.length).toBe(1);
        expect(state.securityEvents[0][2]).toBe('snapshot.restore-as-project');
        expect(state.securityEvents[0][3]).toBe(result.projectId);
        expect(state.commandInserts.length).toBe(1);
        // Сигнер: верификация исходного + подпись нового (projectId/snapshotId уже новые).
        expect(fixture.signer.verify).toHaveBeenCalledTimes(2);
        expect(fixture.signer.signature).toHaveBeenCalledTimes(1);
        // Проект полноценный: REQUIRED-набор назначен.
        expect(fixture.catalog.assignSystemAssets).toHaveBeenCalledWith(result.projectId);
    });

    it('повторный request_key с тем же хэшем: квитанция без повторного переноса данных', async () => {
        const receipt = {
            projectId: 'prj-previous',
            projectName: 'Исходный проект (восстановлен)',
            snapshotId: '33333333-3333-4333-8333-333333333333',
            source: { projectId: SRC_PROJECT, snapshotId: SRC_SNAPSHOT, manifestSha256: state.row!.manifest_sha256, sdkVersion: '0.29.0' },
            headRevision: 1,
        };
        state.previous = {
            request_hash: snapshotHash({ projectId: SRC_PROJECT, kind: 'restore-as-project', input: { id: SRC_SNAPSHOT, ...body } }),
            result: JSON.stringify(receipt),
        };
        fixture = build(state);
        const result = await fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body);
        expect(result).toEqual(receipt);
        expect(state.copied).toEqual([]);
        expect(state.projectInserts).toEqual([]);
    });

    it('CAS: устаревший expectedHeadRevision → Conflict ДО переноса данных', async () => {
        state.headRevision = 5;
        fixture = build(state);
        await expect(
            fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, { ...body, expectedHeadRevision: 4 }),
        ).rejects.toThrow(ConflictException);
        expect(state.copied).toEqual([]);
    });

    it('RBAC: участник с уровнем ниже 3 (Разработчик) → Forbidden', async () => {
        state.account = { is_main_admin: false, enabled: true };
        state.memberRoles = ['Разработчик'];
        fixture = build(state);
        await expect(
            fixture.service.restoreAsProject(makeReq('Разработчик'), SRC_PROJECT, SRC_SNAPSHOT, body),
        ).rejects.toThrow('Недостаточно актуальных прав на снимки проекта.');
        expect(state.copied).toEqual([]);
    });

    it('RBAC: Админ проекта (уровень 3) проходит', async () => {
        state.account = { is_main_admin: false, enabled: true };
        state.memberRoles = ['Админ проекта'];
        fixture = build(state);
        const result = await fixture.service.restoreAsProject(makeReq('Админ проекта'), SRC_PROJECT, SRC_SNAPSHOT, body);
        expect(result.projectId).toMatch(/^prj-/);
    });

    it('невалидный снимок (подпись) → отклонён, проект не создаётся', async () => {
        fixture = build(state);
        fixture.signer.verify.mockRejectedValue(new ConflictException('Подпись снимка или ключ площадки изменились.'));
        await expect(fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body)).rejects.toThrow(
            ConflictException,
        );
        expect(state.copied).toEqual([]);
        expect(state.projectInserts).toEqual([]);
    });

    it('чужой снимок (не в этом проекте) → 404', async () => {
        state.row = null;
        fixture = build(state);
        await expect(fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body)).rejects.toThrow(
            NotFoundException,
        );
        expect(state.copied).toEqual([]);
    });

    it('занятое имя → Conflict + двухфазная зачистка скопированных блоков', async () => {
        state.nameTaken = true;
        fixture = build(state);
        await expect(fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body)).rejects.toThrow(
            'Проект с таким названием уже существует.',
        );
        // Скопировано оба блока, затем зачищены (объект + строка).
        expect(state.copied.length).toBe(2);
        expect(state.removed.length).toBe(2);
        expect(state.deletedBlobs.sort()).toEqual([SHA_A, SHA_B]);
    });

    it('блоки не готовы в namespace → ServiceUnavailable + зачистка', async () => {
        state.blobsPresent = 1;
        fixture = build(state);
        await expect(fixture.service.restoreAsProject(makeReq(), SRC_PROJECT, SRC_SNAPSHOT, body)).rejects.toThrow(
            ServiceUnavailableException,
        );
        expect(state.removed.length).toBe(2);
    });
});

describe('fitRestoreName (OQ-3)', () => {
    it('короткое имя: суффикс без обрезки', () => {
        expect(fitRestoreName('QA')).toBe('QA (восстановлен)');
    });
    it('длинное имя: обрезка базового до 128 суммарно', () => {
        const name = fitRestoreName('x'.repeat(200));
        expect(name.length).toBe(128);
        expect(name.endsWith(' (восстановлен)')).toBe(true);
    });
});
