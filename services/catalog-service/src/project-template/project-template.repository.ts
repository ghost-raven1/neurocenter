import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { securityEvent } from '../access/security-events';
import type { ITemplateVersionContent } from './project-template.validation';

export interface ITemplateHeadRow {
    id: string;
    key: string;
    head_version: number;
    archived_at: Date | null;
    created_by: string;
    created_at: Date;
    updated_at: Date;
}
export interface ITemplateVersionRow {
    template_id: string;
    version: number;
    catalog: ITemplateVersionContent['catalog'];
    knowledge: ITemplateVersionContent['knowledge'];
    roles: ITemplateVersionContent['roles'];
    sha256: string;
    request_key: string;
    created_by: string;
    created_at: Date;
}
export interface ITemplateDetail {
    id: string;
    key: string;
    headVersion: number;
    archivedAt: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
    head: {
        version: number;
        catalog: ITemplateVersionContent['catalog'];
        knowledge: ITemplateVersionContent['knowledge'];
        roles: ITemplateVersionContent['roles'];
        sha256: string;
        createdBy: string;
        createdAt: string;
    };
    versions: number[];
}

/** Immutable-версии шаблона проекта (FR-102): CAS по expectedVersion, idempotency по request_key (AD-D5). */
export class ProjectTemplateRepository {
    constructor(private readonly pool: Pool) {}

    private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const result = await work(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            if ((error as { code?: string }).code === '23505')
                throw new ConflictException('Шаблон с таким ключом уже существует.');
            throw error;
        } finally {
            client.release();
        }
    }

    /** AD-D5: повтор того же request_key с тем же hash — сохранённый результат (no-op). */
    private async idempotent<T>(
        client: PoolClient,
        actor: string,
        requestKey: string,
        hash: string,
        run: () => Promise<T>,
    ): Promise<T> {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
            'project-template:' + actor + ':' + requestKey,
        ]);
        const previous = (
            await client.query(
                'SELECT request_hash,result FROM project_template_requests WHERE actor=$1 AND request_key=$2',
                [actor, requestKey],
            )
        ).rows[0];
        if (previous) {
            if (previous.request_hash !== hash)
                throw new ConflictException('UUID действия уже использован для другого содержимого.');
            return previous.result as T;
        }
        const result = await run();
        await client.query(
            'INSERT INTO project_template_requests(actor,request_key,request_hash,result) VALUES($1,$2,$3,$4)',
            [actor, requestKey, hash, JSON.stringify(result)],
        );
        return result;
    }

    /** Edge 7: ссылки на каталожные сущности должны существовать (404 actionable). */
    private async assertReferences(client: PoolClient, content: ITemplateVersionContent): Promise<void> {
        const missing: string[] = [];
        for (const id of content.catalog.agentIds)
            if (!(await client.query('SELECT 1 FROM agent_catalog WHERE id=$1', [id])).rowCount)
                missing.push('agent:' + id);
        for (const id of content.catalog.skillIds)
            if (!(await client.query("SELECT 1 FROM ai_plugins WHERE id=$1 AND kind='skill'", [id])).rowCount)
                missing.push('skill:' + id);
        for (const id of content.catalog.modelIds)
            if (!(await client.query('SELECT 1 FROM model_catalog WHERE id=$1', [id])).rowCount)
                missing.push('model:' + id);
        for (const item of content.knowledge)
            if (
                !(
                    await client.query(
                        'SELECT 1 FROM project_learning_candidates WHERE project_id=$1 AND key=$2 AND version=$3',
                        [item.projectId, item.key, item.version],
                    )
                ).rowCount
            )
                missing.push(`knowledge:${item.projectId}/${item.key}/v${item.version}`);
        if (missing.length)
            throw new NotFoundException('В шаблоне ссылки на несуществующие сущности: ' + missing.join(', '));
    }

    private async detail(client: PoolClient, template: ITemplateHeadRow): Promise<ITemplateDetail> {
        const head = (
            await client.query<ITemplateVersionRow>(
                'SELECT * FROM project_template_versions WHERE template_id=$1 AND version=$2',
                [template.id, template.head_version],
            )
        ).rows[0];
        const versions = (
            await client.query<{ version: number }>(
                'SELECT version FROM project_template_versions WHERE template_id=$1 ORDER BY version',
                [template.id],
            )
        ).rows;
        if (!head) throw new ConflictException('Ссылка head не указывает на существующую версию шаблона.');
        return {
            id: template.id,
            key: template.key,
            headVersion: template.head_version,
            archivedAt: template.archived_at ? template.archived_at.toISOString() : null,
            createdBy: template.created_by,
            createdAt: template.created_at.toISOString(),
            updatedAt: template.updated_at.toISOString(),
            head: {
                version: head.version,
                catalog: head.catalog,
                knowledge: head.knowledge,
                roles: head.roles,
                sha256: head.sha256,
                createdBy: head.created_by,
                createdAt: head.created_at.toISOString(),
            },
            versions: versions.map((row) => row.version),
        };
    }

    async list(): Promise<Array<Pick<ITemplateDetail, 'id' | 'key' | 'headVersion' | 'archivedAt'>>> {
        const { rows } = await this.pool.query<ITemplateHeadRow>(
            'SELECT * FROM project_templates ORDER BY created_at DESC,id',
        );
        return rows.map((row) => ({
            id: row.id,
            key: row.key,
            headVersion: row.head_version,
            archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
        }));
    }

    async get(id: string): Promise<ITemplateDetail> {
        if (!this.uuid(id)) throw new BadRequestException('Идентификатор шаблона: нужен UUID.');
        const template = (await this.pool.query<ITemplateHeadRow>('SELECT * FROM project_templates WHERE id=$1', [id]))
            .rows[0];
        if (!template) throw new NotFoundException('Шаблон проекта не найден.');
        return this.transaction((client) => this.detail(client, template));
    }

    async create(
        actor: string,
        requestKey: string,
        key: string,
        content: ITemplateVersionContent,
        sha256: string,
    ): Promise<ITemplateDetail> {
        const hash = createHash('sha256').update(`create:${key}:${sha256}`).digest('hex');
        return this.transaction(async (client) =>
            this.idempotent(client, actor, requestKey, hash, async () => {
                await this.assertReferences(client, content);
                const id = randomUUID();
                const created = (
                    await client.query<ITemplateHeadRow>(
                        `INSERT INTO project_templates(id,key,head_version,created_by)
                         VALUES($1,$2,1,$3) RETURNING *`,
                        [id, key, actor],
                    )
                ).rows[0];
                await client.query(
                    `INSERT INTO project_template_versions(template_id,version,catalog,knowledge,roles,sha256,request_key,created_by)
                     VALUES($1,1,$2::jsonb,$3::jsonb,$4::jsonb,$5,$6,$7)`,
                    [
                        id,
                        JSON.stringify(content.catalog),
                        JSON.stringify(content.knowledge),
                        JSON.stringify(content.roles),
                        sha256,
                        requestKey,
                        actor,
                    ],
                );
                await securityEvent(client, {
                    actor,
                    action: 'template.create',
                    resourceId: id,
                    before: null,
                    after: { key, version: 1, sha256 },
                });
                return this.detail(client, created);
            }),
        );
    }

    /** CAS: expectedVersion = текущий head; конфликт — ConflictException (edge 3). */
    async saveVersion(
        actor: string,
        id: string,
        expectedVersion: number,
        requestKey: string,
        content: ITemplateVersionContent,
        sha256: string,
    ): Promise<ITemplateDetail> {
        if (!this.uuid(id)) throw new BadRequestException('Идентификатор шаблона: нужен UUID.');
        const hash = createHash('sha256').update(`version:${id}:${expectedVersion}:${sha256}`).digest('hex');
        return this.transaction(async (client) =>
            this.idempotent(client, actor, requestKey, hash, async () => {
                const template = (
                    await client.query<ITemplateHeadRow>('SELECT * FROM project_templates WHERE id=$1 FOR UPDATE', [id])
                ).rows[0];
                if (!template) throw new NotFoundException('Шаблон проекта не найден.');
                if (template.archived_at)
                    throw new ConflictException('Шаблон архивирован: новые версии запрещены (необратимо).');
                if (template.head_version !== expectedVersion)
                    throw new ConflictException(
                        `Версия шаблона изменилась: текущая ${template.head_version}, ожидалась ${expectedVersion}. Обновите список.`,
                    );
                await this.assertReferences(client, content);
                const version = template.head_version + 1;
                const updated = (
                    await client.query<ITemplateHeadRow>(
                        'UPDATE project_templates SET head_version=$2,updated_at=now() WHERE id=$1 RETURNING *',
                        [id, version],
                    )
                ).rows[0];
                await client.query(
                    `INSERT INTO project_template_versions(template_id,version,catalog,knowledge,roles,sha256,request_key,created_by)
                     VALUES($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6,$7,$8)`,
                    [
                        id,
                        version,
                        JSON.stringify(content.catalog),
                        JSON.stringify(content.knowledge),
                        JSON.stringify(content.roles),
                        sha256,
                        requestKey,
                        actor,
                    ],
                );
                await securityEvent(client, {
                    actor,
                    action: 'template.version',
                    resourceId: id,
                    before: { version: template.head_version },
                    after: { version, sha256 },
                });
                return this.detail(client, updated);
            }),
        );
    }

    /** AD-16: archive необратим (archived→active запрещено — операции «вернуть в актив» нет). */
    async archive(actor: string, id: string, requestKey: string): Promise<ITemplateDetail> {
        if (!this.uuid(id)) throw new BadRequestException('Идентификатор шаблона: нужен UUID.');
        const hash = createHash('sha256').update(`archive:${id}`).digest('hex');
        return this.transaction(async (client) =>
            this.idempotent(client, actor, requestKey, hash, async () => {
                const template = (
                    await client.query<ITemplateHeadRow>('SELECT * FROM project_templates WHERE id=$1 FOR UPDATE', [id])
                ).rows[0];
                if (!template) throw new NotFoundException('Шаблон проекта не найден.');
                if (template.archived_at)
                    throw new ConflictException('Шаблон уже архивирован: возврат в актив запрещён (необратимо).');
                const updated = (
                    await client.query<ITemplateHeadRow>(
                        'UPDATE project_templates SET archived_at=now(),updated_at=now() WHERE id=$1 RETURNING *',
                        [id],
                    )
                ).rows[0];
                await securityEvent(client, {
                    actor,
                    action: 'template.archive',
                    resourceId: id,
                    before: { archivedAt: null },
                    after: { archivedAt: updated.updated_at.toISOString(), headVersion: template.head_version },
                });
                return this.detail(client, updated);
            }),
        );
    }

    private uuid(value: string): boolean {
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
    }
}
