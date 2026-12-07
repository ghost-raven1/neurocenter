// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelHostingView } from '../ModelHosting';
import { useModelHosting } from '../hooks/useModelHosting';
import type { ICatalogModel, IModelHosting } from '../interfaces';
import type { TModelHostingState } from '../ModelHosting';

const io = vi.hoisted(() => ({ hosting: vi.fn(), operate: vi.fn() }));
vi.mock('../api', () => ({ modelCatalogApi: io }));
vi.mock('../../UserBlock/hooks/useAuthRequestOwner', () => {
    const captureOwner = () => () => true;
    return { useAuthRequestOwner: () => ({ captureOwner }) };
});

const model: ICatalogModel = {
    id: 'local-model',
    name: 'QA local',
    description: '',
    capability: 'chat',
    runtime: 'ollama',
    model: 'qa:local',
    manifestSha256: null,
    dimension: null,
    source: 'custom',
    revision: 1,
    createdAt: '',
    updatedAt: '',
};
const remoteModel: ICatalogModel = { ...model, id: 'remote-model', runtime: 'remote-ollama', model: 'qa' };
const operation = (overrides: Partial<IModelHosting['operation']> = {}): NonNullable<IModelHosting['operation']> => ({
    id: 'job-1',
    action: 'start',
    state: 'running',
    stage: 'gguf-blob',
    message: 'Загружаем веса…',
    progress: 40,
    startedAt: '2026-12-07T00:00:00Z',
    finishedAt: null,
    ...overrides,
});
const hosting = (overrides: Partial<IModelHosting> = {}): IModelHosting => ({
    state: 'busy',
    message: 'Подготовка хостинга модели',
    checkedAt: null,
    operation: operation(),
    ...overrides,
});
const state = (operate: ReturnType<typeof vi.fn>, hostingValue: IModelHosting): TModelHostingState => ({
    hosting: hostingValue,
    loading: false,
    busy: true,
    error: '',
    refresh: async () => undefined,
    operate,
});

let container: HTMLDivElement;
beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
});
afterEach(async () => {
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const cancelButton = () =>
    [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Отменить операцию');

it('full view: in-flight операция показывает «Отменить операцию» и шлёт cancel', async () => {
    const operate = vi.fn(async () => hosting());
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <ModelHostingView
                    model={model}
                    canManage
                    state={state(operate, hosting())}
                    onManage={() => undefined}
                />,
            ),
        );
        const cancel = cancelButton();
        expect(cancel).toBeDefined();
        await act(async () => cancel!.click());
        expect(operate).toHaveBeenCalledTimes(1);
        expect(operate.mock.calls[0][0]).toBe('cancel');
    } finally {
        await act(async () => root.unmount());
    }
});

it('full view: cancelled-операция — info-подтверждение, не error', async () => {
    const operate = vi.fn(async () => hosting());
    const value = hosting({
        state: 'stopped',
        message: 'Остановлена',
        operation: operation({ state: 'cancelled', stage: 'cancelled', message: 'Операция отменена оператором.' }),
    });
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <ModelHostingView
                    model={model}
                    canManage
                    state={state(operate, value)}
                    onManage={() => undefined}
                    compact
                />,
            ),
        );
        expect(container.textContent).toContain('Операция отменена оператором.');
        expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
        await act(async () => root.unmount());
    }
});

it('compact: busy-операция — cancel-кнопка, нет canManage — её нет', async () => {
    const operate = vi.fn(async () => hosting());
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(<ModelHostingView model={model} canManage state={state(operate, hosting())} compact />),
        );
        const cancel = cancelButton();
        expect(cancel).toBeDefined();
        await act(async () => cancel!.click());
        expect(operate).toHaveBeenCalledTimes(1);
        expect(operate.mock.calls[0][0]).toBe('cancel');
    } finally {
        await act(async () => root.unmount());
    }
    const noRights = vi.fn(async () => hosting());
    const second = createRoot(container);
    try {
        await act(async () =>
            second.render(
                <ModelHostingView model={model} canManage={false} state={state(noRights, hosting())} compact />,
            ),
        );
        expect(cancelButton()).toBeUndefined();
    } finally {
        await act(async () => second.unmount());
    }
});

it('operate: busy блокирует start, но пропускает cancel', async () => {
    io.hosting.mockImplementation(async () => hosting());
    io.operate.mockImplementation(async () => hosting());
    let captured: TModelHostingState | undefined;
    function Probe() {
        captured = useModelHosting(model);
        return null;
    }
    const root = createRoot(container);
    try {
        await act(async () => root.render(<Probe />));
        expect(captured).toBeDefined();
        expect(captured!.busy).toBe(true);
        await act(async () => {
            await captured!.operate('start');
        });
        expect(io.operate).not.toHaveBeenCalled();
        await act(async () => {
            await captured!.operate('cancel');
        });
        expect(io.operate).toHaveBeenCalledTimes(1);
        expect(io.operate.mock.calls[0][1]).toBe('cancel');
    } finally {
        await act(async () => root.unmount());
    }
});

it('remote-модель: cancel-кнопки нет (управление у провайдера)', async () => {
    const operate = vi.fn(async () => hosting());
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <ModelHostingView
                    model={remoteModel}
                    canManage
                    state={state(operate, hosting())}
                    onManage={() => undefined}
                />,
            ),
        );
        expect(cancelButton()).toBeUndefined();
    } finally {
        await act(async () => root.unmount());
    }
});
