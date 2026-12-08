import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { Pool } from 'pg';
// model-chat/chat-group drags the heavy models/learning graph (→ @neurocenter/asset-contract)
// which does not load under vitest. project-chat.validation only uses chatAgentIds from it.
vi.mock('../../model-chat/chat-group', () => ({
    chatAgentIds: (raw: unknown) => (Array.isArray(raw) ? (raw as string[]) : []),
}));
import { ProjectChatDialogs } from '../project-chat-dialogs';
import { ProjectChatRepository } from '../project-chat.repository';
import { projectChatMode, projectChatSetMode } from '../project-chat.validation';
import { projectChatRoomView } from '../project-chat.utils';
import { DEFAULT_PROJECT_CHAT_ROOM } from '../project-chat.constants';
import type { IProjectChatRoomRow } from '../project-chat.interfaces';
import type { IAccessActor } from '../../access/access.model';

const ADMIN: IAccessActor = { email: 'admin@test', activeRole: 'Главный админ' };

const room = (overrides: Partial<IProjectChatRoomRow> = {}): IProjectChatRoomRow => ({
    project_id: 'prj-1',
    id: DEFAULT_PROJECT_CHAT_ROOM,
    title: 'Общий чат',
    visibility: 'PUBLIC',
    creator_email: null,
    revision: 7,
    agent_ids: [],
    model_id: null,
    model_pin: null,
    ...overrides,
});

describe('FR-401 projectChatMode: room dialogue mode', () => {
    it('accepts the three valid modes', () => {
        expect(projectChatMode('mention')).toBe('mention');
        expect(projectChatMode('discussion')).toBe('discussion');
        expect(projectChatMode('autonomous')).toBe('autonomous');
    });

    it('rejects unknown, non-string and case-mismatched modes with 400', () => {
        expect(() => projectChatMode('autopilot')).toThrow(BadRequestException);
        expect(() => projectChatMode('MENTION')).toThrow(BadRequestException);
        expect(() => projectChatMode(42)).toThrow(BadRequestException);
        expect(() => projectChatMode(undefined)).toThrow(BadRequestException);
    });
});

describe('FR-401 projectChatSetMode: mode-change body', () => {
    it('parses a valid {expectedRevision, mode} body', () => {
        expect(projectChatSetMode({ expectedRevision: 3, mode: 'discussion' })).toEqual({
            expectedRevision: 3,
            mode: 'discussion',
        });
    });

    it('rejects a missing or sub-1 revision, extra keys and bad modes', () => {
        expect(() => projectChatSetMode({ mode: 'discussion' })).toThrow(BadRequestException);
        expect(() => projectChatSetMode({ expectedRevision: 0, mode: 'discussion' })).toThrow(
            BadRequestException,
        );
        expect(() =>
            projectChatSetMode({ expectedRevision: 1, mode: 'discussion', title: 'extra' }),
        ).toThrow(BadRequestException);
        expect(() => projectChatSetMode({ expectedRevision: 1, mode: 'nope' })).toThrow(
            BadRequestException,
        );
    });
});

describe('FR-401 projectChatRoomView: mode default', () => {
    it('defaults to mention when the stored row has no mode column', () => {
        expect(projectChatRoomView(room()).mode).toBe('mention');
    });

    it('preserves an explicit stored mode', () => {
        expect(projectChatRoomView(room({ mode: 'discussion' })).mode).toBe('discussion');
    });
});

interface ModeRecord {
    modeUpdates: string[];
    revisionBumps: number;
}

/** Minimal fake pool that serves the exact SQL of ProjectChatDialogs.setMode (PUBLIC default room). */
const makeFakePool = (overrides: {
    room?: IProjectChatRoomRow;
    projectState?: string;
} = {}) => {
    const stateRoom = overrides.room ?? room();
    const projectState = overrides.projectState ?? 'ACTIVE';
    const record: ModeRecord = { modeUpdates: [], revisionBumps: 0 };
    const sql: string[] = [];
    const account = { enabled: true, is_main_admin: true, display_name: 'Admin' };
    const query = async (rawSql: string, args?: unknown[]) => {
        const s = String(rawSql);
        sql.push(s);
        const base = { rows: [] as unknown[], rowCount: 0 };
        if (/^BEGIN/i.test(s)) return base;
        if (/^(COMMIT|END)$/i.test(s)) return base;
        if (/ROLLBACK/i.test(s)) return base;
        if (s.includes('pg_advisory_xact_lock')) return base;
        if (s.includes('FROM platform_users WHERE email')) return { rows: [account], rowCount: 1 };
        if (s.includes('FROM project_members WHERE lower')) return { rows: [], rowCount: 0 };
        if (s.includes('SELECT state FROM projects'))
            return { rows: [{ state: projectState }], rowCount: 1 };
        if (s.includes('SELECT * FROM project_chat_rooms'))
            return { rows: [stateRoom], rowCount: 1 };
        if (s.includes('UPDATE project_chat_rooms SET mode=')) {
            record.modeUpdates.push(String(args?.[2]));
            return { rows: [stateRoom], rowCount: 1 };
        }
        if (s.includes('UPDATE project_chat_rooms SET revision=revision+1')) {
            record.revisionBumps += 1;
            return { rows: [{ ...stateRoom, revision: stateRoom.revision + 1 }], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL in setMode fake: ${s}`);
    };
    const client = { query, release: () => undefined };
    const pool = { connect: async () => client };
    return { pool: pool as unknown as Pool, record, sql };
};

describe('FR-401 ProjectChatDialogs.setMode (room mode persistence)', () => {
    it('persists a mode change and bumps the room revision once', async () => {
        const { pool, record } = makeFakePool({ room: room({ revision: 7 }) });
        const dialogs = new ProjectChatDialogs(new ProjectChatRepository(pool));
        const summary = await dialogs.setMode('prj-1', ADMIN, DEFAULT_PROJECT_CHAT_ROOM, {
            expectedRevision: 7,
            mode: 'discussion',
        });
        expect(summary.mode).toBe('discussion');
        expect(record.modeUpdates).toEqual(['discussion']);
        expect(record.revisionBumps).toBe(1);
    });

    it('is a no-op (no write) when the mode is already the requested value', async () => {
        const { pool, record } = makeFakePool({ room: room({ revision: 7, mode: 'discussion' }) });
        const dialogs = new ProjectChatDialogs(new ProjectChatRepository(pool));
        const summary = await dialogs.setMode('prj-1', ADMIN, DEFAULT_PROJECT_CHAT_ROOM, {
            expectedRevision: 7,
            mode: 'discussion',
        });
        expect(summary.mode).toBe('discussion');
        expect(record.modeUpdates).toEqual([]);
        expect(record.revisionBumps).toBe(0);
    });

    it('rejects a stale expected revision with 409', async () => {
        const { pool } = makeFakePool({ room: room({ revision: 7 }) });
        const dialogs = new ProjectChatDialogs(new ProjectChatRepository(pool));
        await expect(
            dialogs.setMode('prj-1', ADMIN, DEFAULT_PROJECT_CHAT_ROOM, {
                expectedRevision: 6,
                mode: 'discussion',
            }),
        ).rejects.toThrow(ConflictException);
    });

    it('rejects a read-only (archived) project with 403', async () => {
        const { pool } = makeFakePool({ room: room({ revision: 7 }), projectState: 'ARCHIVED' });
        const dialogs = new ProjectChatDialogs(new ProjectChatRepository(pool));
        await expect(
            dialogs.setMode('prj-1', ADMIN, DEFAULT_PROJECT_CHAT_ROOM, {
                expectedRevision: 7,
                mode: 'discussion',
            }),
        ).rejects.toThrow(ForbiddenException);
    });

    it('rejects a non-UUID room id with 400 before touching storage', async () => {
        const { pool, record } = makeFakePool({ room: room({ revision: 7 }) });
        const dialogs = new ProjectChatDialogs(new ProjectChatRepository(pool));
        await expect(
            dialogs.setMode('prj-1', ADMIN, 'not-a-uuid', {
                expectedRevision: 7,
                mode: 'discussion',
            }),
        ).rejects.toThrow(BadRequestException);
        expect(record.modeUpdates).toEqual([]);
    });
});
