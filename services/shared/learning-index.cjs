'use strict';
/**
 * FR-311 (ticket 13): knowledge + experience search corpora — pure chunking,
 * provenance and staleness logic. No DB, no embeddings here: an embedder is
 * injected by the caller (project-embedding pin) to fill `embedding`.
 *
 * Corpus (3) approved knowledge = approved heads (FR-502). Corpus (4)
 * experience = FR-501 records (experiences + their checks as evidence).
 * Provenance (R9/NFR-4) = record version (knowledge: key+version+approvedAt;
 * experience: experienceId+createdAt) — not just an id.
 * Staleness: the index stores a deterministic snapshot of the corpus; when the
 * current corpus snapshot differs, the index is stale — a search on it is a
 * defect (FR-311), never silent.
 */
const { createHash } = require('node:crypto');

const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');

function canonical(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonical);
    return Object.keys(value)
        .sort()
        .reduce((acc, key) => {
            acc[key] = canonical(value[key]);
            return acc;
        }, {});
}
const digest = (value) =>
    createHash('sha256')
        .update(JSON.stringify(canonical(value)))
        .digest('hex');

const cleanString = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * Корпус (3): одобренные знания (approved heads) → chunks.
 * 1 approved record = 1 chunk (запись = атом, не разрезать). Провенанс =
 * key+version+approvedAt.
 */
function knowledgeChunks(records) {
    if (!Array.isArray(records)) return [];
    const chunks = [];
    for (const record of records) {
        if (!record || typeof record !== 'object') continue;
        const key = cleanString(record.key);
        const version = Number.isSafeInteger(Number(record.version)) ? Number(record.version) : 0;
        if (!key) continue;
        const title = cleanString(record.title);
        const content = cleanString(record.content);
        if (!title && !content) continue; // пустая запись не индексируется
        const text = [title, content].filter(Boolean).join('\n\n');
        const approvedAt = typeof record.approvedAt === 'string' ? record.approvedAt : null;
        chunks.push({
            id: `knowledge:${key}@v${version}`,
            filePath: `learning/knowledge/${key}@v${version}`,
            content: text,
            description: title || null,
            startLine: null,
            endLine: null,
            language: null,
            kind: 'knowledge',
            role: key,
            quirkType: null,
            tags: JSON.stringify({
                kind: 'knowledge',
                key,
                version,
                approvedAt,
                recordId: typeof record.id === 'string' ? record.id : null,
            }),
            contentHash: sha256(text),
            embedding: null,
        });
    }
    return chunks;
}

/**
 * Корпус (4): опыт (записи цикла FR-501) → chunks. 1 experience = 1 chunk;
 * checks-подтверждения — evidence внутри текста. Провенанс =
 * experienceId+createdAt+outcome.
 */
function experienceChunks(records) {
    if (!Array.isArray(records)) return [];
    const chunks = [];
    for (const record of records) {
        if (!record || typeof record !== 'object') continue;
        const id = cleanString(record.id);
        if (!id) continue;
        const title = cleanString(record.title);
        const summary = cleanString(record.summary);
        const evidence = Array.isArray(record.checkSummaries)
            ? record.checkSummaries.filter((item) => typeof item === 'string' && item.trim())
            : [];
        if (!title && !summary && !evidence.length) continue; // пустая запись не индексируется
        const parts = [title, summary];
        if (evidence.length) parts.push(`Evidence:\n- ${evidence.join('\n- ')}`);
        const text = parts.filter(Boolean).join('\n\n');
        const createdAt = typeof record.createdAt === 'string' ? record.createdAt : null;
        chunks.push({
            id: `experience:${id}`,
            filePath: `learning/experience/${id}`,
            content: text,
            description: title || null,
            startLine: null,
            endLine: null,
            language: null,
            kind: 'experience',
            role: 'experience',
            quirkType: null,
            tags: JSON.stringify({
                kind: 'experience',
                experienceId: id,
                createdAt,
                outcome: typeof record.outcome === 'string' ? record.outcome : null,
            }),
            contentHash: sha256(text),
            embedding: null,
        });
    }
    return chunks;
}

/** Оба корпуса разом (знания + опыт). */
function learningChunks(knowledge, experience) {
    return [...knowledgeChunks(knowledge), ...experienceChunks(experience)];
}

/**
 * Детерминированный снимок корпуса (order-independent): sha256 от отсортированных
 * `id|kind|contentHash`. Используется для обнаружения протухшего индекса.
 */
function learningSnapshot(chunks) {
    if (!Array.isArray(chunks)) return sha256('');
    const rows = chunks
        .filter((chunk) => chunk && typeof chunk.id === 'string')
        .map((chunk) => `${chunk.id}|${chunk.kind}|${chunk.contentHash}`)
        .sort();
    return digest(rows);
}

/**
 * Протухший индекс: сохранённый снимок индекса отличается от актуального снимка
 * корпуса → поиск по нему — дефект (не тихий stale, FR-311).
 */
function learningIndexStale(indexedSnapshot, currentSnapshot) {
    return indexedSnapshot !== currentSnapshot;
}

module.exports = {
    sha256,
    knowledgeChunks,
    experienceChunks,
    learningChunks,
    learningSnapshot,
    learningIndexStale,
};
