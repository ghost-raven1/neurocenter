/**
 * FR-608: назначение модели — ОТКРЫТОЕ множество. capability — slug; TS-уровень
 * type-safe (open-string union с известными значениями для автодополнения), runtime
 * принимает любой корректный slug. Закрытый whitelist платформой НЕ заводится.
 */
export type TModelCapability = 'chat' | 'embedding' | 'vision' | 'multimodal' | 'rerank' | (string & Record<never, never>);

/** Справочный набор известных capability (для UI-подсказок/иконок). НЕ блокирующий. */
export const KNOWN_CAPABILITIES = ['chat', 'embedding', 'vision', 'multimodal', 'rerank'] as const;
export type TKnownCapability = (typeof KNOWN_CAPABILITIES)[number];

/** Slug capability: строчные буквы/цифры/дефис, начинается с буквы, ≤32 символа. */
export const isCapabilitySlug = (value: unknown): value is TModelCapability =>
    typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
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
    /** FR-608: смена capability = новый revision + security_event; не «technical» (не требует реимпорта весов). */
    capability?: string;
}
/** Метаданные получены только после проверки runtime и повторной сверки digest. */
export interface IModelVerification {
    manifestSha256: string;
    dimension: number | null;
    /** FR-608: заявленная capability подтверждена реальным вызовом/подтверждением runtime. */
    capabilityConfirmed: boolean;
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
