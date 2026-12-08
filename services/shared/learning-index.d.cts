/** FR-311 (ticket 13): knowledge + experience search corpora — pure chunking, provenance and staleness. */

export interface ILearningKnowledgeRecord {
    id?: string | null;
    key: string;
    version: number;
    kind?: 'lesson' | 'instruction';
    title: string;
    content: string;
    targetAgentId?: string | null;
    approvedAt: string | null;
}
export interface ILearningExperienceRecord {
    id: string;
    title: string;
    summary: string;
    outcome?: string | null;
    createdAt: string | null;
    checkSummaries?: string[];
}
export interface ILearningIndexChunk {
    id: string;
    filePath: string;
    content: string;
    description: string | null;
    startLine: number | null;
    endLine: number | null;
    language: string | null;
    kind: 'knowledge' | 'experience';
    role: string | null;
    quirkType: string | null;
    tags: string | null;
    contentHash: string;
    embedding: number[] | null;
}
export function sha256(text: string): string;
export function knowledgeChunks(records: readonly ILearningKnowledgeRecord[]): ILearningIndexChunk[];
export function experienceChunks(records: readonly ILearningExperienceRecord[]): ILearningIndexChunk[];
export function learningChunks(
    knowledge: readonly ILearningKnowledgeRecord[],
    experience: readonly ILearningExperienceRecord[],
): ILearningIndexChunk[];
export function learningSnapshot(chunks: readonly ILearningIndexChunk[]): string;
export function learningIndexStale(indexedSnapshot: string, currentSnapshot: string): boolean;
