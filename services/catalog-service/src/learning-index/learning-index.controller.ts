import { Body, Controller, Get, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
    LearningIndexService,
    type ILearningIndexBuildResult,
    type ILearningIndexStatus,
} from './learning-index.service';
import type { ILearningIndexSearchResult } from './learning-index.repository';

/**
 * FR-311 (ticket 13): поисковые корпуса знаний + опыта.
 * Build = main-admin (level 4); search/status = чтение (level 1).
 */
@Controller('api/projects/:id/learning/index')
export class LearningIndexController {
    constructor(private readonly learningIndex: LearningIndexService) {}
    @Get('status') status(@Req() req: Request, @Param('id') id: string): Promise<ILearningIndexStatus> {
        return this.learningIndex.status(req, id);
    }
    @Post('build') build(@Req() req: Request, @Param('id') id: string): Promise<ILearningIndexBuildResult> {
        return this.learningIndex.build(req, id);
    }
    @Post('search') search(@Req() req: Request, @Param('id') id: string, @Body() body: unknown): Promise<ILearningIndexSearchResult> {
        return this.learningIndex.search(req, id, body);
    }
}
