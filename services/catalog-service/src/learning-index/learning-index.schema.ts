/**
 * FR-311 (ticket 13): поисковые корпуса знаний (approved heads) + опыта.
 *
 * Отдельные таблицы (не в project_learning_* — те immutable): индекс = производные
 * данные, перезаписываемые при каждой синхронизации. Embedding хранится как JSONB
 * (вектор проектной модели, dimension из project-embedding pin). Провенанс — в
 * `tags` (JSON: версия записи, R9/NFR-4). Снимок корпуса — в `*_state` для
 * обнаружения протухшего индекса (FR-311: поиск по протухшему = дефект).
 */
export const LEARNING_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS project_learning_index (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    chunk_id TEXT NOT NULL CHECK(length(chunk_id)<=512),
    kind TEXT NOT NULL CHECK(kind IN ('knowledge','experience')),
    source_id TEXT NOT NULL,
    file_path TEXT NOT NULL,
    content TEXT NOT NULL,
    description TEXT,
    role TEXT,
    tags TEXT,
    content_hash TEXT NOT NULL CHECK(content_hash ~ '^[a-f0-9]{64}$'),
    embedding JSONB,
    PRIMARY KEY (project_id, chunk_id)
);
CREATE INDEX IF NOT EXISTS project_learning_index_kind
    ON project_learning_index(project_id, kind);
CREATE TABLE IF NOT EXISTS project_learning_index_state (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    snapshot TEXT NOT NULL CHECK(snapshot ~ '^[a-f0-9]{64}$'),
    revision BIGINT NOT NULL DEFAULT 0,
    indexed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
