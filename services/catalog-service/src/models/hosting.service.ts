import { requireFeaturesEnabled } from '../features/require-feature-enabled';
import { GgufRuntimeService } from './gguf-runtime/gguf-runtime.service';
import type { IGgufImportPolicy } from '../../../shared/gguf-import-policy.cjs';
import { DeviceCodexService } from './device-codex.service';
import {
    BadRequestException,
    ConflictException,
    Injectable,
    Optional,
    type OnModuleInit,
    type BeforeApplicationShutdown,
} from '@nestjs/common';
import { createLogger } from '../../../shared/logging.cjs';
import type { PoolClient } from 'pg';
import { AccessDb } from '../access/access-db';
import { ModelsService } from './models.service';
import { OllamaClient } from './ollama-client';
import { ModelHostingRepository } from './hosting.repository';
import { hostingOperation, HostingCancelled } from './hosting.utils';
import {
    type THostingAction,
    type IHostingJobRow,
    type IHostingProgress,
    type IModelHosting,
} from './hosting.interfaces';
import type { IModel } from './model.interfaces';
import { RemoteConnectionService } from './remote-connection.service';
import { isRemoteModel } from './remote-model.utils';
import { ModelBundleRuntime } from './model-bundle-runtime';
import { withModelUsage } from '../model-usage/model-usage.context';
import { projectEmbeddingPin } from './project-embedding.validation';

const lock = "hashtextextended('neurocenter:model-hosting',0)";
const actions: readonly string[] = ['start', 'stop', 'check', 'cancel'];

/** Один исполнитель на общий runtime; процесс HTTP не держит открытый запрос до конца загрузки. */
@Injectable()
export class ModelHostingService implements OnModuleInit, BeforeApplicationShutdown {
    private readonly logger = createLogger('catalog-service');
    private readonly repository: ModelHostingRepository;
    private active?: { abort: AbortController; work: Promise<void>; jobId: string };
    private readonly starting = new Set<Promise<void>>();
    private stopping = false;

    constructor(
        private readonly models: ModelsService,
        private readonly access: AccessDb,
        private readonly runtime: OllamaClient,
        @Optional() private readonly remote?: RemoteConnectionService,
        @Optional() private readonly bundles?: ModelBundleRuntime,
        @Optional() private readonly codex?: DeviceCodexService,
        @Optional() private readonly gguf?: GgufRuntimeService,
    ) {
        this.repository = new ModelHostingRepository(models.pool);
    }

    async onModuleInit(): Promise<void> {
        await this.models.ready();
        const client = await this.models.pool.connect();
        let discard = false;
        const disconnected = () => {
            discard = true;
        };
        client.on('error', disconnected);
        try {
            if (
                (await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${lock}) AS locked`)).rows[0]
                    .locked
            ) {
                try {
                    if (discard) {
                        throw new Error('Потеряна управляющая блокировка хостинга.');
                    }
                    await this.repository.interruptStale(client);
                    if (discard) {
                        throw new Error('Потеряна управляющая блокировка хостинга.');
                    }
                } finally {
                    await client.query(`SELECT pg_advisory_unlock(${lock})`);
                }
            }
        } catch (error) {
            discard = true;
            throw error;
        } finally {
            client.removeListener('error', disconnected);
            client.release(discard);
        }
    }

    async beforeApplicationShutdown(): Promise<void> {
        this.stopping = true;
        this.active?.abort.abort(new Error('Сервис перезапускается. Повторите управление моделью после запуска.'));
        await Promise.allSettled([...this.starting]);
        this.active?.abort.abort(new Error('Сервис перезапускается. Повторите управление моделью после запуска.'));
        await this.active?.work;
    }

    async status(model: IModel): Promise<IModelHosting> {
        if (model.runtime === 'device-codex') {
            if (!this.codex) return { state: 'unavailable', message: 'Подключение Codex недоступно.', checkedAt: null };
            const state = await this.codex.status(model);
            return { state: state.state, message: state.message, checkedAt: null };
        }
        const latest = await this.currentJob(model.id);
        if (latest?.state === 'running') {
            return {
                state: 'busy',
                message: latest.message,
                checkedAt: await this.repository.checkedAt(model.id),
                operation: hostingOperation(latest),
            };
        }
        if (isRemoteModel(model)) {
            if (!this.remote) throw new Error('Сервис удалённых подключений не зарегистрирован.');
            const current = await this.remote.status(model);
            return { ...current, ...(latest ? { operation: hostingOperation(latest) } : {}) };
        }
        const current = await this.runtime.status(model).catch(() => ({
            state: 'unavailable' as const,
            message: 'Хостинг моделей недоступен или отключён администратором сервера.',
            checkedAt: null,
        }));
        return {
            ...current,
            checkedAt:
                current.state === 'ready' || current.state === 'stopped'
                    ? await this.repository.checkedAt(model.id)
                    : null,
            ...(latest ? { operation: hostingOperation(latest) } : {}),
        };
    }

    /** Свободная общая lock доказывает отсутствие исполнителя; восстановление не запускает модель повторно. */
    private async currentJob(modelId: string): Promise<IHostingJobRow | undefined> {
        let latest = await this.repository.latest(modelId);
        if (latest?.state !== 'running') {
            return latest;
        }
        const lease = await this.models.pool.connect();
        let locked = false,
            discard = false;
        const disconnected = () => {
            discard = true;
        };
        const assertConnected = () => {
            if (discard) {
                throw new Error('Потеряно соединение проверки хостинга. Повторите проверку состояния.');
            }
        };
        lease.on('error', disconnected);
        try {
            try {
                locked = (await lease.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${lock}) AS locked`))
                    .rows[0].locked;
            } catch (error) {
                discard = true;
                throw error;
            }
            assertConnected();
            if (locked) {
                await this.repository.interruptStale(lease);
                assertConnected();
                latest = await this.repository.latest(modelId);
                assertConnected();
            }
            return latest;
        } finally {
            try {
                if (locked && !discard) {
                    await lease.query(`SELECT pg_advisory_unlock(${lock})`);
                }
            } catch (error) {
                discard = true;
                // eslint-disable-next-line no-unsafe-finally -- Unlock failure must fail the operation and discard its lease; preserve the existing lifecycle error precedence.
                throw error;
            } finally {
                lease.removeListener('error', disconnected);
                lease.release(discard);
            }
        }
    }

    async control(id: string, input: unknown, actor: string): Promise<IModelHosting> {
        let finished!: () => void;
        const pending = new Promise<void>((resolve) => {
            finished = resolve;
        });
        this.starting.add(pending);
        try {
            return await this.begin(id, input, actor);
        } finally {
            finished();
            this.starting.delete(pending);
        }
    }

    private async begin(id: string, input: unknown, actor: string): Promise<IModelHosting> {
        if (
            !input ||
            typeof input !== 'object' ||
            Array.isArray(input) ||
            !('action' in input) ||
            typeof input.action !== 'string' ||
            !actions.includes(input.action) ||
            !('expectedRevision' in input) ||
            !Number.isSafeInteger(input.expectedRevision) ||
            Number(input.expectedRevision) < 1
        ) {
            throw new BadRequestException('Укажите действие и актуальную ревизию модели.');
        }
        if (this.stopping) {
            throw new ConflictException('Сервис перезапускается. Повторите действие после запуска.');
        }
        const action = input.action as THostingAction;
        const model = await this.models.get(id);
        if (model.revision !== input.expectedRevision) {
            throw new ConflictException('Карточка модели изменилась. Обновите каталог.');
        }
        if (model.archivedAt)
            throw new ConflictException('Модель убрана из общего каталога. Существующие подключения сохранены.');
        if (model.fileImport && !this.gguf)
            throw new ConflictException('Исполнитель GGUF недоступен. Проверьте настройку локального Ollama.');
        const ggufLimits = model.fileImport ? await this.gguf!.limits(model) : undefined;
        if (model.runtime === 'device-codex') {
            if (action !== 'check')
                throw new BadRequestException(
                    'Codex работает на компьютере. Запустите или остановите мост на устройстве.',
                );
            return this.status(model);
        }
        if (isRemoteModel(model) && action !== 'check')
            throw new BadRequestException(
                'Для удалённого API доступна проверка подключения. Управление процессом выполняется у провайдера.',
            );
        const lease = await this.models.pool.connect();
        let transferred = false,
            locked = false,
            released = false,
            discard = false;
        const disconnected = () => {
            discard = true;
        };
        const assertConnected = () => {
            if (discard) {
                throw new Error('Потеряна управляющая блокировка хостинга. Повторите действие.');
            }
        };
        lease.on('error', disconnected);
        try {
            try {
                locked = (await lease.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${lock}) AS locked`))
                    .rows[0].locked;
            } catch (error) {
                discard = true;
                throw error;
            }
            assertConnected();
            if (!locked) {
                lease.removeListener('error', disconnected);
                lease.release(false);
                released = true;
                const running = await this.repository.latest(id);
                if (action === 'cancel') {
                    // Исполнитель держит блокировку: отменить можем только своё живое задание.
                    if (running?.state === 'running' && this.active?.jobId === running.id) {
                        this.active.abort.abort(new HostingCancelled());
                        return {
                            state: 'busy',
                            message: 'Отмена операции выполняется. Дождитесь подтверждения завершения.',
                            checkedAt: await this.repository.checkedAt(id),
                            operation: hostingOperation(running),
                        };
                    }
                    if (running?.state === 'running')
                        return {
                            state: 'busy',
                            message: running.message,
                            checkedAt: await this.repository.checkedAt(id),
                            operation: hostingOperation(running),
                        };
                    return await this.status(model);
                }
                if (running?.state === 'running' && running.action === action) {
                    return {
                        state: 'busy',
                        message: running.message,
                        checkedAt: await this.repository.checkedAt(id),
                        operation: hostingOperation(running),
                    };
                }
                throw new ConflictException(
                    'Управление другой моделью уже выполняется. Дождитесь завершения операции.',
                );
            }
            await this.repository.interruptStale(lease);
            assertConnected();
            const current = await this.models.get(id);
            if (current.revision !== input.expectedRevision) {
                throw new ConflictException('Карточка модели изменилась. Обновите каталог.');
            }
            if (this.stopping) {
                throw new ConflictException('Сервис перезапускается. Повторите действие после запуска.');
            }
            if (action !== 'stop' && action !== 'cancel') await requireFeaturesEnabled(['model_hosting']);
            if (action === 'cancel') {
                // interruptStale выше закрыл незавершённые операции; защищаемся от гонки.
                const running = await this.repository.latest(id);
                if (running?.state === 'running' && this.active?.jobId === running.id) {
                    this.active.abort.abort(new HostingCancelled());
                    return {
                        state: 'busy',
                        message: 'Отмена операции выполняется. Дождитесь подтверждения завершения.',
                        checkedAt: await this.repository.checkedAt(id),
                        operation: hostingOperation(running),
                    };
                }
                return await this.status(current);
            }
            const row = await this.repository.create(lease, id, action, actor);
            const abort = new AbortController();
            if (this.stopping) {
                abort.abort(new Error('Сервис перезапускается. Повторите действие после запуска.'));
            }
            const work = this.execute(lease, current, row, abort, ggufLimits).catch(() => {
                this.logger.error('Исполнитель хостинга завершился. Повторите действие после проверки состояния.');
            });
            this.active = { abort, work, jobId: row.id };
            transferred = true;
            void work.finally(() => {
                if (this.active?.work === work) {
                    this.active = undefined;
                }
            });
            return {
                state: 'busy',
                message: row.message,
                checkedAt: await this.repository.checkedAt(id),
                operation: hostingOperation(row),
            };
        } finally {
            if (!transferred && !released) {
                try {
                    if (locked && !discard) {
                        await lease.query(`SELECT pg_advisory_unlock(${lock})`);
                    }
                } catch (error) {
                    discard = true;
                    // eslint-disable-next-line no-unsafe-finally -- Unlock failure must fail the operation and discard its lease; preserve the existing lifecycle error precedence.
                    throw error;
                } finally {
                    lease.removeListener('error', disconnected);
                    lease.release(discard);
                }
            } else {
                lease.removeListener('error', disconnected);
            }
        }
    }

    private async execute(
        lease: PoolClient,
        model: IModel,
        row: IHostingJobRow,
        abort: AbortController,
        ggufLimits?: IGgufImportPolicy,
    ): Promise<void> {
        let connectionLost = false,
            checkingAccess = false;
        const disconnected = () => {
            connectionLost = true;
            abort.abort(new Error('Потеряна управляющая блокировка. Повторите действие.'));
        };
        lease.on('error', disconnected);
        const deadline = setTimeout(
            () =>
                abort.abort(
                    new Error(
                        'Истёк срок подготовки. Повторите проверку; сохранённые веса и намерение создания используются повторно.',
                    ),
                ),
            ggufLimits?.uploadTimeoutMs ?? 30 * 60 * 1000,
        );
        const watchdog = setInterval(() => {
            if (checkingAccess || abort.signal.aborted) {
                return;
            }
            checkingAccess = true;
            void this.access
                .claims(row.actor)
                .then((claims) => {
                    if (!claims.userRoles.includes('Главный админ')) {
                        abort.abort(new Error('Права управления хостингом отозваны. Операция остановлена.'));
                    }
                })
                .catch(() => abort.abort(new Error('Не удалось подтвердить права управления. Операция остановлена.')))
                .finally(() => {
                    checkingAccess = false;
                });
        }, ggufLimits?.checkIntervalMs ?? 5000);
        let last = 0,
            lastStage = '';
        const progress = async (value: IHostingProgress): Promise<void> => {
            abort.signal.throwIfAborted();
            if (Date.now() - last < 2000 && value.stage === lastStage && value.progress !== 100) {
                return;
            }
            last = Date.now();
            lastStage = value.stage;
            await this.repository.update(row, {
                ...value,
                progress: value.progress === null ? null : Math.max(0, Math.min(100, Math.floor(value.progress))),
            });
        };
        try {
            abort.signal.throwIfAborted();
            const claims = await this.access.claims(row.actor);
            if (!claims.userRoles.includes('Главный админ')) {
                throw new Error('Права управления хостингом отозваны.');
            }
            abort.signal.throwIfAborted();
            if (row.action !== 'stop') await requireFeaturesEnabled(['model_hosting']);
            if (isRemoteModel(model)) {
                if (!this.remote) throw new Error('Сервис удалённых подключений не зарегистрирован.');
                // Hosting commands are main-admin-only and the fresh claims above proved that exact role.
                await withModelUsage(
                    { purpose: 'verification', actorEmail: row.actor, actorRole: 'Главный админ', operationId: row.id },
                    () =>
                        this.remote!.check(
                            model,
                            row.actor,
                            async () => {
                                abort.signal.throwIfAborted();
                                const current = await this.access.claims(row.actor);
                                if (!current.userRoles.includes('Главный админ'))
                                    throw new Error('Права управления подключением отозваны.');
                                const job = await this.repository.latest(model.id),
                                    live = await this.models.get(model.id);
                                if (
                                    job?.id !== row.id ||
                                    job.state !== 'running' ||
                                    projectEmbeddingPin(live) !== projectEmbeddingPin(model)
                                )
                                    throw new ConflictException(
                                        'Операция или версия модели изменились. Повторите проверку.',
                                    );
                                abort.signal.throwIfAborted();
                            },
                            abort.signal,
                        ),
                );
            } else if (row.action === 'stop') {
                const proof = model.fileImport
                    ? await this.gguf!.prepare(model, row.actor, progress, abort.signal, false)
                    : undefined;
                await this.runtime.stop(
                    proof ? { ...model, manifestSha256: proof.manifestSha256 } : model,
                    abort.signal,
                );
            } else {
                const proof = model.fileImport
                    ? await this.gguf!.prepare(model, row.actor, progress, abort.signal, row.action === 'start')
                    : undefined;
                const runtimeModel = proof ? { ...model, manifestSha256: proof.manifestSha256 } : model;
                if (row.action === 'start' && !model.fileImport) {
                    if (!this.bundles) throw new Error('Исполнитель проверенных поставок моделей не зарегистрирован.');
                    await this.bundles.prepare(model, progress, abort.signal);
                }
                const beforeInference = async () => {
                    abort.signal.throwIfAborted();
                    const current = await this.access.claims(row.actor);
                    if (!current.userRoles.includes('Главный админ'))
                        throw new Error('Права управления хостингом отозваны.');
                    const job = await this.repository.latest(model.id),
                        live = await this.models.get(model.id);
                    if (
                        job?.id !== row.id ||
                        job.state !== 'running' ||
                        projectEmbeddingPin(live) !== projectEmbeddingPin(model)
                    )
                        throw new ConflictException('Операция или версия модели изменились. Повторите проверку.');
                    abort.signal.throwIfAborted();
                };
                const verified = await withModelUsage(
                    { purpose: 'verification', actorEmail: row.actor, operationId: row.id, beforeInference },
                    () =>
                        row.action === 'start'
                            ? this.runtime.start(runtimeModel, progress, abort.signal)
                            : this.runtime.check(runtimeModel, abort.signal),
                );
                abort.signal.throwIfAborted();
                await this.models.pinVerified(model, verified, row.actor, async () => {
                    abort.signal.throwIfAborted();
                    const current = await this.access.claims(row.actor);
                    if (!current.userRoles.includes('Главный админ')) {
                        throw new Error('Права управления хостингом отозваны.');
                    }
                    abort.signal.throwIfAborted();
                });
            }
            abort.signal.throwIfAborted();
            await this.repository.update(
                row,
                {
                    stage: 'completed',
                    message:
                        row.action === 'stop'
                            ? 'Модель выгружена из памяти. Веса сохранены.'
                            : 'Проверка модели пройдена.',
                    progress: 100,
                },
                'completed',
            );
        } catch (error) {
            const reason = abort.signal.aborted ? abort.signal.reason : error;
            let cancelled = reason instanceof HostingCancelled;
            let message =
                reason instanceof Error && !('code' in reason)
                    ? reason.message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1000)
                    : 'Управление хостингом не выполнено. Проверьте доступ к хранилищу и повторите действие.';
            if (cancelled && model.fileImport && this.gguf) {
                // Зачистка частичного артефакта подтверждена до записи конечного состояния (no fire-and-forget).
                try {
                    await this.gguf.cleanupPartial(model, row.actor, new AbortController().signal);
                } catch (cleanupError) {
                    cancelled = false;
                    message =
                        'Отмена запрошена, но состояние runtime не подтверждено. Проверьте модель и повторите действие.';
                    this.logger.error(
                        'Не удалось зачистить частичный артефакт при отмене хостинга: ' +
                            (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
                    );
                }
            }
            try {
                await this.repository.update(
                    row,
                    {
                        stage: cancelled ? 'cancelled' : 'failed',
                        message,
                        progress: null,
                    },
                    cancelled ? 'cancelled' : 'failed',
                );
            } catch {
                this.logger.error(
                    'Не удалось сохранить отказ хостинга; незавершённая операция будет закрыта после восстановления связи.',
                );
            }
        } finally {
            clearTimeout(deadline);
            clearInterval(watchdog);
            lease.removeListener('error', disconnected);
            try {
                if (!connectionLost) {
                    await lease.query(`SELECT pg_advisory_unlock(${lock})`);
                }
            } catch {
                connectionLost = true;
            } finally {
                lease.release(connectionLost);
            }
        }
    }
}
