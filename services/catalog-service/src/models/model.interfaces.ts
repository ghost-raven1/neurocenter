declare const capabilityBrand: unique symbol;
/** Открытое множество назначений модели (FR-608): любой валидный slug.
 *  Известные значения — справочные (KNOWN_CAPABILITIES), не whitelist. */
export type TModelCapability = string & { readonly [capabilityBrand]: true };
const capability = (value: string): TModelCapability => value as TModelCapability;
export const isCapabilitySlug = (value: unknown): value is TModelCapability =>
    typeof value === 'string' && value.length <= 32 && /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(value);
/** Справочный набор для UI-подсказок и иконок; валидация его не ограничивает (FR-608). */
export const KNOWN_CAPABILITIES: readonly TModelCapability[] = ['chat', 'embedding', 'vision', 'multimodal', 'rerank'].map(
    capability,
);
export const EMBEDDING_CAPABILITY: TModelCapability = capability('embedding');
export type TModelRuntime = 'ollama' | 'remote-openai' | 'remote-ollama' | 'device-codex';

/** Карточка модели хранит имя в реестре, но не даёт задавать адрес серверного runtime. */
export interface IModel {
    id: string;
    name: string;
    description: string;
    capability: TModelCapability;
    runtime: TModelRuntime;
    model: string;
    manifestSha256: string | null;
    /** Checked local file identity; never an Ollama manifest digest or a bundle receipt. */
    fileImport?: IGgufFileImport;
    /** Для удалённого API это проверенная конфигурация, а не SHA весов провайдера. */
    verificationSha256?: string | null;
    modelVersion?: string;
    dimension: number | null;
    source: 'builtin' | 'custom';
    revision: number;
    createdAt: string;
    updatedAt: string;
    archivedAt?: string | null;
    /** Канонический pin для CAS назначения; вычисляется сервером, не хранится в descriptor. */
    modelPin?: string;
}

export type TModelDescriptor = Pick<
    IModel,
    | 'description'
    | 'capability'
    | 'runtime'
    | 'model'
    | 'manifestSha256'
    | 'dimension'
    | 'source'
    | 'verificationSha256'
    | 'modelVersion'
    | 'fileImport'
>;
export interface IModelCreate {
    name: string;
    description?: string;
    capability: TModelCapability;
    model: string;
    dimension?: number | null;
    runtime?: TModelRuntime;
    modelVersion?: string;
}
export interface IValidatedModelCreate extends Omit<Required<IModelCreate>, 'modelVersion'> {
    modelVersion?: string;
}
export interface IModelUpdate {
    expectedRevision: number;
    name?: string;
    description?: string;
    model?: string;
    modelVersion?: string;
    dimension?: number | null;
    /** Смена назначения = новая ревизия карточки + security_event (R9, FR-608). */
    capability?: TModelCapability;
}
/** Метаданные получены только после проверки runtime и повторной сверки digest. */
export interface IModelVerification {
    manifestSha256: string;
    dimension: number | null;
}
export interface IModelList {
    items: IModel[];
    assignedModelIds: string[];
}
export interface IProjectModel {
    projectId: string;
    modelId: string;
    addedBy: string;
    addedAt: string;
}
import type { IGgufFileImport } from '../../../shared/gguf-import';
