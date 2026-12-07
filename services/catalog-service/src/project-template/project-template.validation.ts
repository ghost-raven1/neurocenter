import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { ROLES } from '../access/access.model';

/** Шаблон проекта — только ссылки на каталожные сущности, без копий данных (FR-102). */
export interface ITemplateCatalog {
    agentIds: string[];
    skillIds: string[];
    modelIds: string[];
}
export interface ITemplateKnowledgeRef {
    projectId: string;
    key: string;
    version: number;
}
export interface ITemplateRoles {
    creator?: string;
    invited?: string;
}
export interface ITemplateVersionContent {
    catalog: ITemplateCatalog;
    knowledge: ITemplateKnowledgeRef[];
    roles: ITemplateRoles;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Детерминированный SHA версии: canonical-JSON (sorted keys) содержимого. */
export function templateVersionSha(content: ITemplateVersionContent): string {
    const canonical = (value: unknown): string =>
        JSON.stringify(value, (_key, item) => {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
                return Object.keys(item)
                    .sort()
                    .reduce(
                        (acc, key) => ((acc[key] = (item as Record<string, unknown>)[key]), acc),
                        {} as Record<string, unknown>,
                    );
            }
            return item;
        });
    return createHash('sha256').update(canonical(content)).digest('hex');
}

export function templateUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_RE.test(value))
        throw new BadRequestException(`Поле ${field}: нужен UUID действия.`);
    return value.toLowerCase();
}

export function templateKey(value: unknown): string {
    if (typeof value !== 'string' || !KEY_RE.test(value) || value.length > 64)
        throw new BadRequestException(
            'Ключ шаблона: строчные латинские буквы и цифры, группы через дефис, до 64 символов.',
        );
    return value;
}

function idList(value: unknown, field: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 100)
        throw new BadRequestException(`Поле ${field}: массив ссылок, не более 100 элементов.`);
    const seen = new Set<string>();
    for (const item of value) {
        if (typeof item !== 'string' || !ID_RE.test(item))
            throw new BadRequestException(`Поле ${field}: ссылки — строки до 128 символов.`);
        seen.add(item);
    }
    return [...seen].sort();
}

function idObject(value: unknown, field: string): ITemplateCatalog {
    if (value === undefined) return { agentIds: [], skillIds: [], modelIds: [] };
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new BadRequestException(`Поле ${field}: объект ссылок {agentIds, skillIds, modelIds}.`);
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source))
        if (!['agentIds', 'skillIds', 'modelIds'].includes(key))
            throw new BadRequestException(`Поле ${field}: неизвестный элемент «${key}».`);
    return {
        agentIds: idList(source.agentIds, `${field}.agentIds`),
        skillIds: idList(source.skillIds, `${field}.skillIds`),
        modelIds: idList(source.modelIds, `${field}.modelIds`),
    };
}

function knowledgeItem(value: unknown, index: number): ITemplateKnowledgeRef {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new BadRequestException(`Знание №${index + 1}: объект {projectId, key, version}.`);
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source))
        if (!['projectId', 'key', 'version'].includes(key))
            throw new BadRequestException(`Знание №${index + 1}: неизвестный элемент «${key}».`);
    if (typeof source.projectId !== 'string' || !ID_RE.test(source.projectId))
        throw new BadRequestException(`Знание №${index + 1}: projectId — строка до 128 символов.`);
    if (typeof source.key !== 'string' || !KEY_RE.test(source.key) || source.key.length > 64)
        throw new BadRequestException(`Знание №${index + 1}: key — slug до 64 символов.`);
    if (!Number.isSafeInteger(source.version) || (source.version as number) < 1)
        throw new BadRequestException(`Знание №${index + 1}: version — целое число от 1.`);
    return { projectId: source.projectId, key: source.key, version: source.version as number };
}

function knowledgeList(value: unknown): ITemplateKnowledgeRef[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 100)
        throw new BadRequestException('Поле knowledge: массив ссылок, не более 100 элементов.');
    const items = value.map(knowledgeItem);
    const seen = new Set<string>();
    for (const item of items) {
        const id = `${item.projectId}/${item.key}/${item.version}`;
        if (seen.has(id)) throw new BadRequestException(`Знание ${id}: дублирующая ссылка.`);
        seen.add(id);
    }
    return items.sort((a, b) =>
        `${a.projectId}/${a.key}/${a.version}`.localeCompare(`${b.projectId}/${b.key}/${b.version}`),
    );
}

function roleValue(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !(ROLES as readonly string[]).includes(value))
        throw new BadRequestException(`Поле ${field}: роль из списка «${ROLES.join('», «')}».`);
    return value;
}

function roleObject(value: unknown): ITemplateRoles {
    if (value === undefined) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new BadRequestException('Поле roles: объект {creator?, invited?}.');
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source))
        if (!['creator', 'invited'].includes(key))
            throw new BadRequestException(`Поле roles: неизвестный слот «${key}».`);
    return {
        creator: roleValue(source.creator, 'roles.creator'),
        invited: roleValue(source.invited, 'roles.invited'),
    };
}

/** Парсит содержимое версии шаблона в нормализованном виде (детерминированный SHA). */
export function parseTemplateContent(body: unknown): ITemplateVersionContent {
    if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new BadRequestException('Содержимое шаблона: объект {catalog?, knowledge?, roles?}.');
    const source = body as Record<string, unknown>;
    for (const key of Object.keys(source))
        if (!['catalog', 'knowledge', 'roles'].includes(key))
            throw new BadRequestException(`Неизвестное поле «${key}»: шаблон принимает catalog, knowledge, roles.`);
    return {
        catalog: idObject(source.catalog, 'catalog'),
        knowledge: knowledgeList(source.knowledge),
        roles: roleObject(source.roles),
    };
}

/** Шаблон — конфигурация, а не данные: пустой catalog/knowledge/roles допустим (edge 9). */
export const EMPTY_TEMPLATE_CONTENT: ITemplateVersionContent = {
    catalog: { agentIds: [], skillIds: [], modelIds: [] },
    knowledge: [],
    roles: {},
};
