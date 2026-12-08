// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Switch } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TProjectState } from '../../../core/api/interfaces';
import ProjectDetail from '../ProjectDetail';
import { stubModalBrowser } from '../../../features/ModelCatalog/tests/browser.fixture';

/** Мутируемое состояние redux (useSelector читает отсюда). */
const testState = vi.hoisted(() => ({
    userBlock: { user: null as unknown },
    projects: {
        list: [],
        page: 1,
        size: 10,
        total: 0,
        query: '',
        loading: false,
        listError: null,
        listRequestId: null,
        authScope: 'scope',
        authRequestId: null,
        selectedId: 'p1',
        selected: null as unknown,
        selectedLoading: false,
        selectedRequestId: null,
        selectedError: null,
    },
}));
const mockDispatch = vi.hoisted(() => vi.fn(async (a: unknown) => a));
const bff = vi.hoisted(() => ({
    getProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
}));

vi.mock('react-redux', () => ({
    useSelector: (sel: (s: unknown) => unknown) => sel(testState),
    useStore: () => ({ getState: () => testState, dispatch: mockDispatch }),
}));
vi.mock('../../../core/hooks', () => ({ useAppDispatch: () => mockDispatch }));
vi.mock('../../../core/api/bff', () => ({ default: bff }));
vi.mock('../../../core/socket/hooks/useSectionUpdates', () => ({ useSectionUpdates: () => {} }));
vi.mock('../../../features/McpBridge/hooks/useBridge', () => ({
    useBridge: () => ({ reload: () => {} }),
}));
vi.mock('../../../features/UserBlock/hooks/useAuthRequestOwner', () => ({
    useAuthRequestOwner: () => ({ captureOwner: () => () => true }),
}));
// Тяжёлые дочерние вкладки/панели — заглушки (тестит заголовок + действия).
vi.mock('../../Operations/OperationsQueue', () => ({ default: () => null }));
vi.mock('../../Store/Store', () => ({ default: () => null }));
vi.mock('../components/ProjectBackups', () => ({ default: () => null }));
vi.mock('../features/RagQuota/RagQuotaPanel', () => ({ default: () => null }));
vi.mock('../components/RagTab', () => ({ default: () => null }));
vi.mock('../components/MembersTab', () => ({ default: () => null }));
vi.mock('../features/ProjectSnapshots/ProjectSnapshots', () => ({
    ProjectSnapshots: () => null,
}));
vi.mock('../features/ProjectLearning/ProjectLearning', () => ({
    ProjectLearning: () => null,
}));
vi.mock('../features/ProjectSize/ProjectSize', () => ({ ProjectSize: () => null }));
vi.mock('../features/ProjectSize/ProjectFolderDataSize', () => ({
    ProjectFolderDataSize: () => null,
}));

const makeProject = (state: TProjectState): unknown => ({
    id: 'p1',
    name: 'proj',
    externalResourceId: 'ext-1',
    state,
    createdAt: '2026-01-01T00:00:00.000Z',
    activeOperations: 0,
    retainedBytes: null,
    retainedSizeError: null,
    fsRootPath: '/p',
    retention: 3,
    headRevision: 1,
    head: { snapshotId: 's1', snapshotDate: '2026-01-01', author: 'a', headRevision: 1 },
});
const makeUser = (activeRole: string, projectRoles: unknown[] = []): unknown => ({
    id: 'u1',
    email: 'u@test',
    principalName: 'u',
    activeRole,
    userRoles: [activeRole],
    projectRoles,
    routePermissions: [],
});

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    stubModalBrowser();
    // matchMedia: старые (addListener) + новые (addEventListener) API для antd Grid.
    vi.stubGlobal(
        'matchMedia',
        vi.fn((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    );
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
        },
    );
    vi.clearAllMocks();
    testState.userBlock.user = makeUser('Главный админ');
    testState.projects.selected = makeProject('ACTIVE');
    testState.projects.selectedId = 'p1';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
});

async function renderDetail(): Promise<void> {
    await act(async () => {
        root?.render(
            <MemoryRouter initialEntries={['/projects/p1']}>
                <Switch>
                    <Route path="/projects/:projectId">
                        <ProjectDetail />
                    </Route>
                </Switch>
            </MemoryRouter>,
        );
    });
}

const buttonLabels = (): string[] =>
    Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');

describe('FR-103: ProjectDetail — действия жизненного цикла (archive/lock/unlock)', () => {
    it('level>=3 + ACTIVE: Архивировать / Заблокировать / Удалить', async () => {
        await renderDetail();
        const labels = buttonLabels();
        expect(labels).toContain('Архивировать');
        expect(labels).toContain('Заблокировать');
        expect(labels).toContain('Удалить проект');
    });

    it('level>=3 + LOCKED: Разблокировать (recovery), без Архивировать', async () => {
        testState.projects.selected = makeProject('LOCKED');
        await renderDetail();
        const labels = buttonLabels();
        expect(labels).toContain('Разблокировать');
        expect(labels).not.toContain('Архивировать');
        expect(labels).toContain('Удалить проект');
    });

    it('level>=3 + ARCHIVED: Восстановить (возврат в ACTIVE)', async () => {
        testState.projects.selected = makeProject('ARCHIVED');
        await renderDetail();
        const labels = buttonLabels();
        expect(labels).toContain('Восстановить');
        expect(labels).not.toContain('Заблокировать');
    });

    it('level<3 (Наблюдатель, без grant): действий НЕТ (RBAC)', async () => {
        testState.userBlock.user = makeUser('Наблюдатель');
        testState.projects.selected = makeProject('ACTIVE');
        await renderDetail();
        const labels = buttonLabels();
        expect(labels).not.toContain('Архивировать');
        expect(labels).not.toContain('Заблокировать');
        expect(labels).not.toContain('Удалить проект');
    });

    it('state показан через StatusTag (подпись состояния)', async () => {
        testState.projects.selected = makeProject('LOCKED');
        await renderDetail();
        expect(container.textContent).toContain('Заблокирован');
    });
});
