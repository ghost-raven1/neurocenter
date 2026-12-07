import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { IAccessActor, IAccessClaims } from '../access/access.model';
import { ProjectTemplateRepository, type ITemplateDetail } from './project-template.repository';
import {
    EMPTY_TEMPLATE_CONTENT,
    parseTemplateContent,
    templateKey,
    templateUuid,
    templateVersionSha,
} from './project-template.validation';

/** Lifecycle шаблона проекта (FR-102) — только главный админ (level 4). */
@Injectable()
export class ProjectTemplateService {
    private readonly repository: ProjectTemplateRepository;

    constructor(
        pool: Pool,
        private readonly claims: (email: string) => Promise<IAccessClaims>,
    ) {
        this.repository = new ProjectTemplateRepository(pool);
    }

    /** FR-102: создание/хранение/версионирование/архивация шаблона — главный админ. */
    private async requireMain(actor: IAccessActor): Promise<void> {
        const userClaims = await this.claims(String(actor?.email ?? ''));
        if (actor?.activeRole !== 'Главный админ' || !userClaims.userRoles.includes('Главный админ'))
            throw new ForbiddenException('Нужна роль «Главный админ».');
    }

    async list(actor: IAccessActor) {
        await this.requireMain(actor);
        return this.repository.list();
    }

    async get(actor: IAccessActor, id: string): Promise<ITemplateDetail> {
        await this.requireMain(actor);
        return this.repository.get(id);
    }

    async create(actor: IAccessActor, body: Record<string, unknown>): Promise<ITemplateDetail> {
        await this.requireMain(actor);
        const key = templateKey(body.key);
        const requestKey = templateUuid(body.requestKey, 'requestKey');
        const content = this.content(body);
        return this.repository.create(actor.email, requestKey, key, content, templateVersionSha(content));
    }

    async saveVersion(actor: IAccessActor, id: string, body: Record<string, unknown>): Promise<ITemplateDetail> {
        await this.requireMain(actor);
        const expected = body.expectedVersion;
        if (!Number.isSafeInteger(expected) || (expected as number) < 1)
            throw new BadRequestException('Поле expectedVersion: целое число версии от 1.');
        const requestKey = templateUuid(body.requestKey, 'requestKey');
        const content = this.content(body);
        return this.repository.saveVersion(
            actor.email,
            id,
            expected as number,
            requestKey,
            content,
            templateVersionSha(content),
        );
    }

    async archive(actor: IAccessActor, id: string, body: Record<string, unknown>): Promise<ITemplateDetail> {
        await this.requireMain(actor);
        const requestKey = templateUuid(body.requestKey, 'requestKey');
        return this.repository.archive(actor.email, id, requestKey);
    }

    /** Шаблон без знаний/ролей допустим (edge 9) — пустое содержимое валидно. */
    private content(body: Record<string, unknown>): ReturnType<typeof parseTemplateContent> {
        const { key: _key, requestKey: _requestKey, expectedVersion: _expected, ...contentBody } = body;
        return Object.keys(contentBody).length ? parseTemplateContent(contentBody) : EMPTY_TEMPLATE_CONTENT;
    }
}
