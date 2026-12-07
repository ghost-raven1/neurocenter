import {
    BadRequestException,
    ConflictException,
    ForbiddenException,
    Injectable,
    Logger,
    NotFoundException,
    ServiceUnavailableException,
    type OnModuleDestroy,
    type OnModuleInit,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { createPool } from '../database/pool';
import { CatalogService } from '../catalog/catalog.service';
import { DeviceStore } from '../devices/device-store';
import { DeviceJobs } from '../devices/device-jobs';
import { managedBinding } from '../devices/device-compatibility';
import { normalizeEmail, roleLevel, type IAccessActor } from '../access/access.model';
import { securityEvent } from '../access/security-events';
import { assertInternal } from '../access/access.controller';
import {
    SnapshotRepository,
    snapshotUuid,
    snapshotCreateInput,
    snapshotInput,
    snapshotHash,
    snapshotExpectedHead,
    assertSnapshotHead,
} from './snapshot-repository';
import { SnapshotStorage, type ISnapshotBlob } from './snapshot-storage';
import { SnapshotSigner } from './snapshot-signature';
import { SnapshotCommands, fitRestoreName } from './snapshot-commands';
import { SnapshotGarbageCollector } from './snapshot-gc';
import { SNAPSHOT_CHUNK_BYTES } from '../../../shared/project-snapshot.cjs';
import { createLogger } from '../../../shared/logging.cjs';
import type { ISnapshotCreate, ISnapshotRestoreInput, ISnapshotRestoreResult, ISnapshotRow } from './snapshot-interfaces';

/** AD-D3 fallback period: one in-process GC attempt per hour (OQ-1 of story-s3-snapshot-gc). */
const GC_FALLBACK_INTERVAL_MS = 60 * 60 * 1000;
const log = createLogger('catalog-service');

/** The HTTP service schedules work; full LanceDB verification runs outside this process. */
@Injectable()
export class SnapshotService implements OnModuleInit, OnModuleDestroy {
    readonly pool = createPool(
        { connectionString: process.env.CATALOG_PG_URL || 'postgresql://rag:rag@localhost:5432/catalog', max: 6 },
        'snapshots',
    );
    readonly repository = new SnapshotRepository(this.pool);
    readonly signer = new SnapshotSigner();
    readonly commands: SnapshotCommands;
    private readonly logger = new Logger('SnapshotService');
    private store?: SnapshotStorage;
    private transfers = 0;
    private gcFallbackTimer?: NodeJS.Timeout;
    private gcRunning = false;
    constructor(
        private readonly catalog: CatalogService,
        private readonly devices: DeviceStore,
        private readonly jobs: DeviceJobs,
    ) {
        this.commands = new SnapshotCommands(this.repository, this.signer, this.catalog);
    }
    async onModuleInit(): Promise<void> {
        await this.catalog.ensureSchema();
        await this.devices.ready();
        this.gcFallbackTimer = setInterval(() => {
            void this.gcFallbackTick();
        }, GC_FALLBACK_INTERVAL_MS);
        this.gcFallbackTimer.unref();
    }
    async onModuleDestroy(): Promise<void> {
        if (this.gcFallbackTimer) clearInterval(this.gcFallbackTimer);
        await this.pool.end();
    }
    storage(): SnapshotStorage {
        return (this.store ??= new SnapshotStorage(this.pool));
    }
    /** A live verifier is the one that heartbeats within the shared liveness window. */
    private async verifierLive(): Promise<boolean> {
        return !!(
            await this.pool.query(
                "SELECT 1 FROM project_snapshot_verifiers WHERE sdk_version='0.29.0' AND last_seen>now()-interval '60 seconds' AND ($1::text IS NULL OR image_digest=$1) LIMIT 1",
                [process.env.SNAPSHOT_VERIFIER_IMAGE_DIGEST ?? null],
            )
        ).rowCount;
    }
    /**
     * AD-D3 in-process GC fallback: when no live verifier is present, reclaim expired DELETING
     * snapshots through the same ratified two-phase collector. The verifier-triggered endpoint
     * remains the primary path; the collector's advisory lock keeps concurrent runs idempotent.
     */
    async gcFallbackTick(): Promise<void> {
        if (this.gcRunning) return;
        this.gcRunning = true;
        try {
            if (await this.verifierLive()) return;
            const due = (
                await this.pool.query(
                    "SELECT 1 FROM project_snapshots WHERE status='DELETING' AND delete_after<=now() LIMIT 1",
                )
            ).rowCount;
            if (!due) return;
            const result = await new SnapshotGarbageCollector(this).collect();
            if (result.processed || result.deleted)
                this.logger.log(
                    'Snapshot GC fallback reclaimed ' +
                        result.processed +
                        ' blob reference(s) and ' +
                        result.deleted +
                        ' snapshot(s).',
                );
        } catch (error) {
            // AD-O8: error.message не уходит — shared-логгер применяет allowlist name/code/causeCode.
            log.warn('Snapshot GC fallback tick failed', { err: error });
        } finally {
            this.gcRunning = false;
        }
    }
    actor(req: Request): IAccessActor {
        assertInternal(req.headers['x-neurocenter-internal']);
        try {
            const actor = JSON.parse(decodeURIComponent(String(req.headers['x-bridge-actor'] || ''))) as IAccessActor;
            if (typeof actor.activeRole !== 'string') throw new Error();
            return { email: normalizeEmail(actor.email), activeRole: actor.activeRole };
        } catch {
            throw new ForbiddenException('Не подтверждён пользователь снимка.');
        }
    }
    async capabilities() {
        if (process.env.SNAPSHOT_EXECUTOR_ENABLED !== undefined && process.env.SNAPSHOT_EXECUTOR_ENABLED !== '1')
            return {
                available: false,
                reason: 'Исполнитель проверки снимков не подготовлен. Подготовьте его для новых публикаций.',
                format: 'neurocenter.lancedb-snapshot/v1',
                chunkBytes: SNAPSHOT_CHUNK_BYTES,
                maxBytes: Number(process.env.SNAPSHOT_MAX_BYTES || 16 * 1024 ** 3),
            };
        let reason: string | null = null;
        try {
            this.storage();
            await this.signer.signature({ purpose: 'configuration-check' });
        } catch {
            reason = 'Настройте хранилище и приватный ключ подписи снимков.';
        }
        if (!reason && !(await this.verifierLive())) reason = 'Исполнитель проверки снимков не на связи.';
        return {
            available: reason === null,
            reason,
            format: 'neurocenter.lancedb-snapshot/v1',
            chunkBytes: SNAPSHOT_CHUNK_BYTES,
            maxBytes: Number(process.env.SNAPSHOT_MAX_BYTES || 16 * 1024 ** 3),
        };
    }
    async create(req: Request, project: string, body: ISnapshotCreate) {
        snapshotCreateInput(body);
        const actor = this.actor(req),
            capabilities = await this.capabilities();
        if (!capabilities.available) throw new ServiceUnavailableException(capabilities.reason!);
        const device = await this.devices.owned(actor, body?.deviceId);
        if (!Array.isArray(device.report.capabilities) || !device.report.capabilities.includes('project-snapshots-v1'))
            throw new ConflictException('Обновите мост для полной публикации снимков LanceDB.');
        if (managedBinding(device.report, project) !== body?.expectedBindingId)
            throw new ConflictException('Привязка компьютера изменилась.');
        const row = await this.repository.create(project, actor, body);
        if (!row.job_id && row.status === 'UPLOADING') {
            try {
                const job = await this.jobs.create(actor, {
                    kind: 'publish-project-snapshot',
                    deviceId: row.device_id,
                    projectId: project,
                    requestKey: body.requestKey,
                    expectedBindingId: row.binding_id,
                    snapshotId: row.id,
                });
                await this.pool.query(
                    'UPDATE project_snapshots SET job_id=$2 WHERE id=$1 AND (job_id IS NULL OR job_id=$2)',
                    [row.id, job.id],
                );
            } catch (error) {
                await this.repository.transaction(project, actor, 3, async (client) => {
                    const job = (
                        await client.query(
                            "SELECT id FROM bridge_jobs WHERE kind='publish-project-snapshot' AND email=$1 AND device_id=$2 AND project_id=$3 AND payload->>'snapshotId'=$4 ORDER BY created_at LIMIT 1",
                            [actor.email, row.device_id, project, row.id],
                        )
                    ).rows[0];
                    if (job)
                        await client.query('UPDATE project_snapshots SET job_id=$2 WHERE id=$1 AND job_id IS NULL', [
                            row.id,
                            job.id,
                        ]);
                    else {
                        const closed = await client.query(
                            "UPDATE project_snapshots SET status='REJECTED',error='Не удалось поставить передачу в очередь. Создайте снимок заново.' WHERE id=$1 AND status='UPLOADING' AND job_id IS NULL RETURNING id",
                            [row.id],
                        );
                        if (closed.rowCount)
                            await securityEvent(client, {
                                actor: actor.email,
                                action: 'snapshot.schedule.failed',
                                resourceId: row.id,
                                before: { status: 'UPLOADING' },
                                after: { status: 'REJECTED' },
                            });
                    }
                });
                throw error;
            }
        }
        return (await this.repository.list(project, actor)).find((item) => item.snapshotId === row.id)!;
    }
    /**
     * FR-104: restore a verified snapshot as a NEW project.
     *
     * Path: verify (fail-closed) -> CAS pre-check -> idempotency pre-check ->
     * physical blob copy into the new project namespace (idempotent, resumable)
     * -> transactional command (project entity + re-signed snapshot row + refs + head + audit)
     * -> system asset assignment. On any failure after the copy starts, the copied
     * blobs are purged (best effort, two-phase like GC) — the source project is never mutated.
     */
    async restoreAsProject(
        req: Request,
        project: string,
        id: string,
        body: ISnapshotRestoreInput,
    ): Promise<ISnapshotRestoreResult> {
        snapshotInput(body, ['requestKey', 'expectedHeadId', 'expectedHeadRevision']);
        if (!snapshotUuid(body.requestKey)) throw new BadRequestException('Нужен сохранённый UUID действия.');
        snapshotExpectedHead(body);
        const actor = this.actor(req);
        const source = (await this.pool.query('SELECT * FROM projects WHERE id=$1', [project])).rows[0];
        if (!source) throw new NotFoundException('Проект не найден.');
        const row = (
            await this.pool.query<ISnapshotRow>(
                'SELECT * FROM project_snapshots WHERE project_id=$1 AND id=$2',
                [project, id],
            )
        ).rows[0];
        if (!row) throw new NotFoundException('Снимок не найден.');
        await this.commands.verified(row);
        // CAS pre-check (authoritative check repeats in the transaction): fail before any data transfer.
        assertSnapshotHead(source, body);
        // RBAC pre-check (level >= 3, authoritative check repeats in the transaction): fail before the copy.
        const account = (
            await this.pool.query('SELECT is_main_admin,enabled FROM platform_users WHERE email=$1', [actor.email])
        ).rows[0];
        if (!account?.enabled) throw new ForbiddenException('Учётная запись отключена.');
        if (!(actor.activeRole === 'Главный админ' && account.is_main_admin)) {
            const members = (
                await this.pool.query(
                    'SELECT role FROM project_members WHERE project_id=$1 AND lower(principal_name)=$2',
                    [project, actor.email],
                )
            ).rows;
            if (!members.some((member: { role: string }) => member.role === actor.activeRole && roleLevel(member.role) >= 3))
                throw new ForbiddenException('Недостаточно актуальных прав на снимки проекта.');
        }
        const hash = snapshotHash({ projectId: project, kind: 'restore-as-project', input: { id, ...body } });
        const cancelled = (
            await this.pool.query('SELECT 1 FROM project_snapshot_cancelled_commands WHERE email=$1 AND request_key=$2', [
                actor.email,
                body.requestKey,
            ])
        ).rows[0];
        if (cancelled) throw new ConflictException('Действие отменено. Для нового действия нужен новый UUID.');
        const previous = (
            await this.pool.query(
                'SELECT request_hash,result FROM project_snapshot_commands WHERE email=$1 AND request_key=$2',
                [actor.email, body.requestKey],
            )
        ).rows[0];
        if (previous) {
            if (previous.request_hash !== hash)
                throw new ConflictException('UUID уже использован для другого действия. Выберите новый.');
            return JSON.parse(previous.result) as ISnapshotRestoreResult;
        }
        const refs = (
            await this.pool.query<{ sha256: string }>(
                'SELECT sha256 FROM project_snapshot_blob_refs WHERE snapshot_id=$1 ORDER BY sha256',
                [id],
            )
        ).rows;
        if (!refs.length) throw new ConflictException('Опись снимка не содержит блоков.');
        const newProjectId = 'prj-' + randomUUID();
        const storage = this.storage();
        const copied: string[] = [];
        try {
            for (const ref of refs) {
                const bytes = await storage.read(project, ref.sha256);
                await storage.put(newProjectId, ref.sha256, bytes);
                copied.push(ref.sha256);
            }
        } catch (error) {
            await this.cleanupRestoredBlobs(newProjectId);
            throw error;
        }
        try {
            const result = await this.commands.restoreAsProject(project, id, actor, body, {
                newProjectId,
                newSnapshotId: randomUUID(),
                projectName: fitRestoreName(String(source.name)),
            });
            // A restored project is a full project: REQUIRED system assets, same as createProject.
            await this.catalog.assignSystemAssets(newProjectId);
            return result;
        } catch (error) {
            await this.cleanupRestoredBlobs(newProjectId);
            throw error;
        }
    }
    /** Two-phase purge of blobs copied for a failed restore (same intent discipline as GC). */
    private async cleanupRestoredBlobs(projectId: string): Promise<void> {
        const storage = this.storage();
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const rows = (
                await client.query<ISnapshotBlob & { sha256: string }>(
                    "UPDATE project_snapshot_blobs SET state='DELETING' WHERE project_id=$1 AND state='LIVE' RETURNING sha256,bytes,storage_id,version_id",
                    [projectId],
                )
            ).rows;
            await client.query('COMMIT'); // Never undo this intent after touching the object store.
            for (const row of rows) {
                try {
                    await storage.remove(projectId, row.sha256, row);
                    const deleteClient = await this.pool.connect();
                    try {
                        await deleteClient.query('BEGIN');
                        await deleteClient.query(
                            "DELETE FROM project_snapshot_blobs WHERE project_id=$1 AND sha256=$2 AND state='DELETING'",
                            [projectId, row.sha256],
                        );
                        await deleteClient.query('COMMIT');
                    } catch (error) {
                        await deleteClient.query('ROLLBACK').catch(() => undefined);
                        throw error;
                    } finally {
                        deleteClient.release();
                    }
                } catch (error) {
                    log.warn('Не удалось очистить блок после отмены restore-as-project', { err: error });
                }
            }
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            log.warn('Не удалось очистить данные нового проекта после отмены restore-as-project', { err: error });
        } finally {
            client.release();
        }
    }
    /** Keep the memory slot until a slow receiver finishes or disconnects. */
    async binary(res: Response, read: () => Promise<Buffer>): Promise<void> {
        if (this.transfers >= 3)
            throw new ServiceUnavailableException('Сейчас передаются три блока снимков. Повторите позже.');
        this.transfers++;
        const timer = setTimeout(() => res.destroy(new Error('snapshot-download-timeout')), 120000);
        timer.unref();
        try {
            const bytes = await read();
            if (res.destroyed) return;
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Length', bytes.length);
            await new Promise<void>((resolve, reject) => {
                const clean = () => {
                    res.off('finish', done);
                    res.off('close', done);
                    res.off('error', failed);
                };
                const done = () => {
                    clean();
                    resolve();
                };
                const failed = (error: Error) => {
                    clean();
                    reject(error);
                };
                res.once('finish', done);
                res.once('close', done);
                res.once('error', failed);
                res.send(bytes);
            });
        } finally {
            clearTimeout(timer);
            this.transfers--;
        }
    }
    /** Every data-plane request revalidates the exact live device lease, role and folder binding. */
    async publication(
        req: Request,
        project: string,
        id: string,
        receipt = false,
    ): Promise<{ row: ISnapshotRow; actor: IAccessActor }> {
        if (!snapshotUuid(id)) throw new BadRequestException('Неверный идентификатор публикации.');
        assertInternal(req.headers['x-neurocenter-internal']);
        const token = String(req.headers.authorization || '').replace(/^Bearer /, ''),
            device = await this.devices.identity(token);
        const jobId = String(req.headers['x-neurocenter-job-id'] || ''),
            lease = String(req.headers['x-neurocenter-job-lease'] || '');
        if (!snapshotUuid(jobId) || !snapshotUuid(lease))
            throw new ForbiddenException('Нужна действующая аренда публикации.');
        const job = (
            await this.pool.query(
                "SELECT * FROM bridge_jobs WHERE id=$1 AND device_id=$2 AND lease=$3 AND state='running' AND lease_until>now()",
                [jobId, device.id, lease],
            )
        ).rows[0];
        if (
            !job ||
            job.kind !== 'publish-project-snapshot' ||
            job.project_id !== project ||
            job.payload.snapshotId !== id
        )
            throw new ForbiddenException('Задание не разрешает эту публикацию.');
        await this.jobs.authorize(device, jobId, lease, receipt ? { snapshotReceipt: true } : undefined);
        const actor = { email: device.email, activeRole: String(job.role) };
        const row = await this.repository.transaction(project, actor, 3, async (client) => {
            const value = await this.repository.row(client, project, id, true);
            if (
                value.email !== device.email ||
                value.device_id !== device.id ||
                value.binding_id !== job.payload.bindingId ||
                (value.job_id && value.job_id !== jobId) ||
                (!['UPLOADING', 'VERIFYING', 'VERIFIED'].includes(value.status) &&
                    !(receipt && value.upload_completed_at))
            )
                throw new ConflictException('Публикация закрыта или её привязка изменилась.');
            if (!value.job_id)
                await client.query('UPDATE project_snapshots SET job_id=$2 WHERE id=$1 AND job_id IS NULL', [
                    id,
                    jobId,
                ]);
            return value;
        });
        return { row, actor };
    }
    async upload(req: Request, project: string, id: string, sha: string): Promise<{ sha256: string; bytes: number }> {
        const { row } = await this.publication(req, project, id);
        if (row.status !== 'UPLOADING' || !row.manifest)
            throw new ConflictException('Сначала закрепите опись публикуемого снимка.');
        const part = row.manifest.files.flatMap((file) => file.chunks).find((chunk) => chunk.sha256 === sha);
        if (!part) throw new ForbiddenException('Блок не входит в закреплённую опись.');
        if (
            String(req.headers['content-type'] || '')
                .split(';')[0]
                .trim()
                .toLowerCase() !== 'application/octet-stream'
        )
            throw new BadRequestException('Передайте двоичный блок потоком.');
        const declared = req.headers['content-length'];
        if (declared !== undefined && String(part.size) !== declared)
            throw new BadRequestException('Размер блока отличается от описи.');
        if (this.transfers >= 3)
            throw new ServiceUnavailableException('Сейчас передаются три блока снимков. Повторите позже.');
        this.transfers++;
        const timer = setTimeout(() => req.destroy(new Error('snapshot-upload-timeout')), 120000);
        timer.unref();
        try {
            const chunks: Buffer[] = [];
            let received = 0;
            const hash = createHash('sha256');
            for await (const value of req) {
                const bytes = Buffer.from(value);
                received += bytes.length;
                if (received > part.size) throw new BadRequestException('Блок превышает подтверждённый размер.');
                hash.update(bytes);
                chunks.push(bytes);
            }
            if (received !== part.size || hash.digest('hex') !== sha)
                throw new ConflictException('Блок усечён или его SHA изменился.');
            await this.publication(req, project, id);
            await this.storage().put(project, sha, Buffer.concat(chunks));
            await this.publication(req, project, id);
            return { sha256: sha, bytes: received };
        } finally {
            clearTimeout(timer);
            this.transfers--;
        }
    }
    async download(req: Request, project: string, id: string, sha: string): Promise<Buffer> {
        const actor = this.actor(req);
        await this.repository.transaction(project, actor, 1, async (client) => {
            const row = await this.repository.row(client, project, id);
            if (
                row.status !== 'VERIFIED' ||
                !row.manifest?.files.some((file) => file.chunks.some((chunk) => chunk.sha256 === sha))
            )
                throw new ForbiddenException('Блок не принадлежит доступному проверенному снимку.');
        });
        return this.storage().read(project, sha);
    }
}
