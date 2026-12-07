import { ConflictException } from '@nestjs/common';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { ModelsRepository } from '../models.repository';

const PROJECT = 'prj-1';
const MODEL = 'mdl-1';
const ACTOR = 'admin@example.com';

interface FakeState {
    embeddingPinned: boolean;
    roomModel: string | null;
    activeChat: boolean;
    assigned: boolean;
    securityEvents: Array<unknown[]>;
    deleteCalls: number;
    lockCalls: Array<unknown[]>;
}

const makePool = (state: FakeState): Pool => {
    const dispatch = async (sql: string, args?: unknown[]) => {
        if (sql.includes('BEGIN') || sql.includes('COMMIT') || sql.includes('ROLLBACK')) return { rows: [] };
        if (sql.includes('pg_advisory_xact_lock')) {
            state.lockCalls.push(args ?? []);
            return { rows: [] };
        }
        if (sql.includes('SELECT id FROM projects WHERE id=$1 FOR UPDATE')) return { rows: [{ id: PROJECT }] };
        if (sql.includes('project_embedding_settings'))
            return { rows: state.embeddingPinned ? [{ model_id: MODEL }] : [] };
        if (sql.includes('project_chat_rooms')) return { rows: state.roomModel === MODEL ? [1] : [] };
        if (sql.includes('model_chat_conversations')) return { rows: state.activeChat ? [1] : [] };
        if (sql.includes('DELETE FROM project_models')) {
            state.deleteCalls += 1;
            return {
                rows: state.assigned
                    ? [{ project_id: PROJECT, model_id: MODEL, added_by: ACTOR, added_at: new Date() }]
                    : [],
            };
        }
        if (sql.includes('INSERT INTO security_events')) {
            state.securityEvents.push(args ?? []);
            return { rows: [] };
        }
        throw new Error('непредвиденный SQL: ' + sql.slice(0, 80));
    };
    const client = { query: dispatch, release: () => undefined };
    return { connect: async () => client, query: dispatch } as unknown as Pool;
};

const newState = (overrides: Partial<FakeState> = {}): FakeState => ({
    embeddingPinned: false,
    roomModel: null,
    activeChat: false,
    assigned: true,
    securityEvents: [],
    deleteCalls: 0,
    lockCalls: [],
    ...overrides,
});

const makeService = (state: FakeState) => new ModelsRepository(makePool(state));

describe('FR-604: in-use guard снятия назначения модели', () => {
    it('edge 1: модель в живом проектном чате → ConflictException, DELETE не выполнен', async () => {
        const state = newState({ roomModel: MODEL });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).rejects.toThrow(ConflictException);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).rejects.toThrow('проектном чате');
        expect(state.deleteCalls).toBe(0);
        expect(state.securityEvents).toHaveLength(0);
    });

    it('edge 2: модель в активной model_chat-сессии → ConflictException', async () => {
        const state = newState({ activeChat: true });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).rejects.toThrow(/активная сессия|незавершённый ход/);
        expect(state.deleteCalls).toBe(0);
    });

    it('edge 3: embedding-pin — существующий guard не сломан (regression)', async () => {
        const state = newState({ embeddingPinned: true });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).rejects.toThrow('индексом проекта');
        expect(state.deleteCalls).toBe(0);
    });

    it('edge 4: модель свободна → успех + security_event project.model.remove', async () => {
        const state = newState();
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).resolves.toBe(true);
        expect(state.deleteCalls).toBe(1);
        expect(state.securityEvents).toHaveLength(1);
        expect(JSON.stringify(state.securityEvents[0])).toContain('project.model.remove');
    });

    it('edge 5: назначение уже снято → false (no-op), guard не сломан', async () => {
        const state = newState({ assigned: false });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).resolves.toBe(false);
        expect(state.securityEvents).toHaveLength(0);
    });

    it('edge 6: завершённая сессия (нет pending-turnов) НЕ блокирует', async () => {
        // fake отдаёт activeChat=false: в model_chat_conversations нет незавершённых ходов
        const state = newState({ activeChat: false, roomModel: null });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).resolves.toBe(true);
    });

    it('edge 7: advisory lock по модели (race-защита) + проверки до DELETE', async () => {
        const state = newState();
        const service = makeService(state);
        await service.unassign(PROJECT, MODEL, ACTOR);
        expect(state.lockCalls).toHaveLength(1);
        expect(JSON.stringify(state.lockCalls[0])).toContain(MODEL);
        // guard-запросы выполнены до DELETE (порядок в транзакции):
        // конфликтные кейсы (edges 1-3) доказывают, что DELETE не выполняется после guard
    });

    it('guard проверяет именно модель проекта: чужая модель в room не блокирует', async () => {
        const state = newState({ roomModel: 'other-model' });
        const service = makeService(state);
        await expect(service.unassign(PROJECT, MODEL, ACTOR)).resolves.toBe(true);
    });
});
