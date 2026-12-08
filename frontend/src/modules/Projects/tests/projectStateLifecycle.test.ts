import { describe, expect, it, vi } from 'vitest';

import type { IProjectDetail, IProjectSummary, TProjectState } from '../../../core/api/interfaces';

const bff = vi.hoisted(() => ({
    updateProject: vi.fn(),
}));
vi.mock('../../../core/api/bff', () => ({ default: bff }));

import reducer from '../redux/reducers';
import { updateProjectState } from '../redux/actions';
import type { IProjectsState } from '../redux/interfaces';

const detail = (state: TProjectState): IProjectDetail =>
    ({ id: 'p1', name: 'proj', state } as unknown as IProjectDetail);
const summary = (state: TProjectState): IProjectSummary =>
    ({ id: 'p1', name: 'proj', state } as unknown as IProjectSummary);

const noopDispatch = async (action: unknown): Promise<unknown> => action;
const noopGetState = (): unknown => ({});
const axiosError = (status: number): unknown => ({ isAxiosError: true, response: { status } });

describe('FR-103: updateProjectState thunk (PATCH /api/projects/:id {state})', () => {
    it('PATCHes the target state and resolves the updated project', async () => {
        bff.updateProject.mockResolvedValueOnce(detail('ARCHIVED'));
        const action = await updateProjectState({ projectId: 'p1', state: 'ARCHIVED' })(
            noopDispatch,
            noopGetState,
            {},
        );
        expect(bff.updateProject).toHaveBeenCalledWith('p1', { state: 'ARCHIVED' });
        expect(action.type).toBe('projects/updateProjectState/fulfilled');
        expect((action.payload as IProjectDetail).state).toBe('ARCHIVED');
    });

    it('403 → actionable error: причина + следующий шаг (NFR-3)', async () => {
        bff.updateProject.mockRejectedValueOnce(axiosError(403));
        const action = await updateProjectState({ projectId: 'p1', state: 'LOCKED' })(
            noopDispatch,
            noopGetState,
            {},
        );
        expect(action.type).toBe('projects/updateProjectState/rejected');
        expect(action.payload.status).toBe(403);
        expect(action.payload.message).toMatch(/Недостаточно прав/);
        expect(action.payload.message).toMatch(/администратор/);
    });

    it('404 → проект не найден', async () => {
        bff.updateProject.mockRejectedValueOnce(axiosError(404));
        const action = await updateProjectState({ projectId: 'p1', state: 'ARCHIVED' })(
            noopDispatch,
            noopGetState,
            {},
        );
        expect(action.payload.status).toBe(404);
        expect(action.payload.message).toMatch(/не найден|удалён/);
    });

    it('сетевая ошибка (без статуса) → «не удалось связаться»', async () => {
        bff.updateProject.mockRejectedValueOnce(new Error('boom'));
        const action = await updateProjectState({ projectId: 'p1', state: 'ARCHIVED' })(
            noopDispatch,
            noopGetState,
            {},
        );
        expect(action.payload.status).toBeNull();
        expect(action.payload.message).toMatch(/связаться с сервером/i);
    });
});

describe('FR-103: projects reducer — updateProjectState.fulfilled синхронизирует state', () => {
    it('обновляет selected и запись в списке', () => {
        const initial = reducer(undefined, { type: '@@INIT' }) as IProjectsState;
        const seeded: IProjectsState = {
            ...initial,
            selectedId: 'p1',
            selected: detail('ACTIVE'),
            list: [summary('ACTIVE')],
        };
        const next = reducer(
            seeded,
            updateProjectState.fulfilled(detail('ARCHIVED'), 'req1', {
                projectId: 'p1',
                state: 'ARCHIVED',
            }),
        ) as IProjectsState;
        expect(next.selected?.state).toBe('ARCHIVED');
        expect(next.list[0].state).toBe('ARCHIVED');
    });

    it('не трогает чужие проекты в списке', () => {
        const initial = reducer(undefined, { type: '@@INIT' }) as IProjectsState;
        const seeded: IProjectsState = {
            ...initial,
            selectedId: 'p1',
            selected: detail('ACTIVE'),
            list: [summary('ACTIVE'), { id: 'p2', name: 'other', state: 'ACTIVE' } as IProjectSummary],
        };
        const next = reducer(
            seeded,
            updateProjectState.fulfilled(detail('LOCKED'), 'req1', {
                projectId: 'p1',
                state: 'LOCKED',
            }),
        ) as IProjectsState;
        expect(next.list[0].state).toBe('LOCKED');
        expect(next.list[1].state).toBe('ACTIVE');
    });
});
