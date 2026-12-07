import { Body, Controller, ForbiddenException, Get, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { assertInternal } from '../access/access.controller';
import { IAccessActor } from '../access/access.model';
import { ProjectTemplateService } from './project-template.service';

/**
 * Шаблоны проекта (FR-102): org-уровень, только главный админ (level 4).
 * Внутренний токен + bridge-актор — тот же канал, что и platform/users.
 */
@Controller()
export class ProjectTemplateController {
    constructor(private readonly templates: ProjectTemplateService) {}

    @Get('api/project-templates')
    async list(@Req() req: Request) {
        return this.templates.list(this.actor(req));
    }

    @Get('api/project-templates/:id')
    async get(@Req() req: Request, @Param('id') id: string) {
        return this.templates.get(this.actor(req), id);
    }

    @Post('api/project-templates')
    async create(@Req() req: Request, @Body() body: Record<string, unknown>) {
        return this.templates.create(this.actor(req), body);
    }

    @Post('api/project-templates/:id/versions')
    async saveVersion(@Req() req: Request, @Param('id') id: string, @Body() body: Record<string, unknown>) {
        return this.templates.saveVersion(this.actor(req), id, body);
    }

    @Post('api/project-templates/:id/archive')
    async archive(@Req() req: Request, @Param('id') id: string, @Body() body: Record<string, unknown>) {
        return this.templates.archive(this.actor(req), id, body);
    }

    private actor(req: Request): IAccessActor {
        assertInternal(req.headers['x-neurocenter-internal']);
        const actor = JSON.parse(
            decodeURIComponent(String(req.headers['x-bridge-actor'] || 'null')),
        ) as IAccessActor | null;
        if (!actor || typeof actor.email !== 'string') throw new ForbiddenException('Нужен авторизованный актор.');
        return actor;
    }
}
