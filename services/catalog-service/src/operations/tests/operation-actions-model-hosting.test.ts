import { describe, expect, it, vi } from 'vitest';
import { OperationActionsService } from '../operation-actions.service';

const ACTOR = 'admin@example.test';
const MODEL_ID = 'model-ops-cancel';
const JOB_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN = {
    email: ACTOR,
    activeRole: 'Главный админ',
    claims: { userRoles: ['Главный админ'], projects: [], pluginIds: [], skillPaths: [] },
};
const USER = {
    email: ACTOR,
    activeRole: 'Проектный админ',
    claims: { userRoles: ['Проектный админ'], projects: [], pluginIds: [], skillPaths: [] },
};

const operation = (overrides: Record<string, unknown> = {}) => ({
    operationId: 'op-model-' + JOB_ID,
    type: 'MODEL',
    projectId: null,
    resourceType: 'model',
    resourceId: MODEL_ID,
    actor: ACTOR,
    state: 'RUNNING',
    ...overrides,
});

interface IDb {
    job: { id: string; state: string; action: string; model_id: string; actor: string; message: string } | null;
    card: { revision: number; runtime: string } | null;
}

function makePool(db: IDb) {
    return {
        query: async (sql: string, params: unknown[]) => {
            if (sql.includes('FROM model_hosting_jobs WHERE operation_id=')) return { rows: db.job ? [db.job] : [] };
            if (sql.includes('FROM model_hosting_jobs WHERE id=')) return { rows: db.job ? [db.job] : [] };
            if (sql.includes('SELECT state,message FROM model_hosting_jobs'))
                return { rows: db.job ? [{ state: db.job.state, message: db.job.message }] : [] };
            if (sql.includes('FROM model_catalog WHERE id=')) return { rows: db.card ? [db.card] : [] };
            return { rows: [] };
        },
    };
}

function fixture(db: IDb, hostingControl: ReturnType<typeof vi.fn>) {
    const service = new OperationActionsService(
        {} as never,
        { pool: makePool(db) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { control: hostingControl } as never,
        {} as never,
    );
    const snapshot = (op: Record<string, unknown>, actor: unknown) =>
        (service as unknown as { snapshot(op: Record<string, unknown>, actor: unknown): Promise<unknown> }).snapshot(
            op,
            actor,
        );
    const execute = (op: Record<string, unknown>, target: Record<string, unknown>, actor: unknown) =>
        (
            service as unknown as {
                execute(
                    request: unknown,
                    op: Record<string, unknown>,
                    action: string,
                    key: string,
                    target: Record<string, unknown>,
                    executor: string,
                    actor: unknown,
                ): Promise<unknown>;
            }
        ).execute({}, op, 'cancel', '22222222-2222-4222-8222-222222222222', target, 'model-hosting', actor);
    return { service, snapshot, execute };
}

const runningJob = () => ({
    id: JOB_ID,
    state: 'running',
    action: 'start',
    model_id: MODEL_ID,
    actor: ACTOR,
    message: 'Подготовка хостинга модели',
});

describe('FR-602: operation journal — model-hosting cancel', () => {
    it('running-job локальной модели + главный админ — cancel поддерживается', async () => {
        const db: IDb = { job: runningJob(), card: { revision: 3, runtime: 'ollama' } };
        const { snapshot } = fixture(db, vi.fn());
        const value = (await snapshot(operation(), ADMIN)) as {
            capabilities: {
                executor: string;
                cancel: { supported: boolean; reason?: string };
            };
            target: Record<string, unknown>;
        };
        expect(value.capabilities.executor).toBe('model-hosting');
        expect(value.capabilities.cancel.supported).toBe(true);
        expect(value.target).toMatchObject({ id: MODEL_ID, jobId: JOB_ID, state: 'running', revision: 3 });
    });

    it('не главный админ — отмена не поддерживается', async () => {
        const db: IDb = { job: runningJob(), card: { revision: 3, runtime: 'ollama' } };
        const { snapshot } = fixture(db, vi.fn());
        const value = (await snapshot(operation(), USER)) as {
            capabilities: { cancel: { supported: boolean; reason?: string } };
        };
        expect(value.capabilities.cancel.supported).toBe(false);
        expect(value.capabilities.cancel.reason).toContain('главного администратора');
    });

    it('завершённая операция — отмена недоступна', async () => {
        const db: IDb = {
            job: { ...runningJob(), state: 'completed', message: 'Проверка модели пройдена.' },
            card: { revision: 3, runtime: 'ollama' },
        };
        const { snapshot } = fixture(db, vi.fn());
        const value = (await snapshot(operation(), ADMIN)) as {
            capabilities: { cancel: { supported: boolean; reason?: string } };
        };
        expect(value.capabilities.cancel.supported).toBe(false);
        expect(value.capabilities.cancel.reason).toContain('уже завершена');
    });

    it('удалённая модель — отмена недоступна', async () => {
        const db: IDb = { job: runningJob(), card: { revision: 3, runtime: 'remote-ollama' } };
        const { snapshot } = fixture(db, vi.fn());
        const value = (await snapshot(operation(), ADMIN)) as {
            capabilities: { cancel: { supported: boolean; reason?: string } };
        };
        expect(value.capabilities.cancel.supported).toBe(false);
        expect(value.capabilities.cancel.reason).toContain('не поддерживает отмену');
    });

    it('чужая операция — отмена недоступна', async () => {
        const db: IDb = {
            job: { ...runningJob(), actor: 'other@example.test' },
            card: { revision: 3, runtime: 'ollama' },
        };
        const { snapshot } = fixture(db, vi.fn());
        const value = (await snapshot(operation(), ADMIN)) as {
            capabilities: { cancel: { supported: boolean } };
        };
        expect(value.capabilities.cancel.supported).toBe(false);
    });

    it('dispatch: in-flight — RUNNING с подтверждением отмены', async () => {
        const db: IDb = { job: runningJob(), card: { revision: 3, runtime: 'ollama' } };
        const control = vi.fn(async () => ({
            state: 'busy',
            message: 'Отмена операции выполняется. Дождитесь подтверждения завершения.',
            checkedAt: null,
        }));
        const { execute } = fixture(db, control);
        const result = (await execute(operation(), { id: MODEL_ID, revision: 3 }, ADMIN)) as {
            operationId: string;
            state: string;
            message: string;
        };
        expect(control).toHaveBeenCalledWith(MODEL_ID, { action: 'cancel', expectedRevision: 3 }, ACTOR);
        expect(result.state).toBe('RUNNING');
        expect(result.message).toContain('Отмена операции выполняется');
    });

    it('dispatch: job уже cancelled — CANCELLED с receipt-сообщением', async () => {
        const db: IDb = {
            job: { ...runningJob(), state: 'cancelled', message: 'Операция отменена оператором.' },
            card: { revision: 3, runtime: 'ollama' },
        };
        const control = vi.fn(async () => ({
            state: 'stopped',
            message: 'Остановлена',
            checkedAt: null,
            operation: undefined,
        }));
        const { execute } = fixture(db, control);
        const result = (await execute(operation(), { id: MODEL_ID, revision: 3 }, ADMIN)) as {
            state: string;
            message: string;
        };
        expect(result.state).toBe('CANCELLED');
        expect(result.message).toBe('Операция отменена оператором.');
    });
});
