/** Frozen structural facts introduced by project templates (FR-102). */
export const PROJECT_TEMPLATE_SCHEMA_CONTRACT = [
    {
        kind: 'column',
        id: 'project_template_requests.actor',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_requests.created_at',
        definition: { type: 'timestamp with time zone', default: 'now()', notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_requests.request_hash',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_requests.request_key',
        definition: { type: 'uuid', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_requests.result',
        definition: { type: 'jsonb', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.catalog',
        definition: { type: 'jsonb', default: "'{}'::jsonb", notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.created_at',
        definition: { type: 'timestamp with time zone', default: 'now()', notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.created_by',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.knowledge',
        definition: { type: 'jsonb', default: "'[]'::jsonb", notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.request_key',
        definition: { type: 'uuid', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.roles',
        definition: { type: 'jsonb', default: "'{}'::jsonb", notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.sha256',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.template_id',
        definition: { type: 'uuid', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_template_versions.version',
        definition: { type: 'integer', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.archived_at',
        definition: { type: 'timestamp with time zone', default: null, notNull: false },
    },
    {
        kind: 'column',
        id: 'project_templates.created_at',
        definition: { type: 'timestamp with time zone', default: 'now()', notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.created_by',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.head_version',
        definition: { type: 'integer', default: '0', notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.id',
        definition: { type: 'uuid', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.key',
        definition: { type: 'text', default: null, notNull: true },
    },
    {
        kind: 'column',
        id: 'project_templates.updated_at',
        definition: { type: 'timestamp with time zone', default: 'now()', notNull: true },
    },
    {
        kind: 'constraint',
        id: 'project_template_requests.project_template_requests_pkey',
        definition: { type: 'p', validated: true, definition: 'PRIMARY KEY (actor, request_key)' },
    },
    {
        kind: 'constraint',
        id: 'project_template_requests.project_template_requests_request_hash_check',
        definition: { type: 'c', validated: true, definition: "CHECK (request_hash ~ '^[a-f0-9]{64}$'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_requests.project_template_requests_result_check',
        definition: { type: 'c', validated: true, definition: "CHECK (jsonb_typeof(result) = 'object'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_catalog_check',
        definition: { type: 'c', validated: true, definition: "CHECK (jsonb_typeof(catalog) = 'object'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_knowledge_check',
        definition: { type: 'c', validated: true, definition: "CHECK (jsonb_typeof(knowledge) = 'array'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_pkey',
        definition: { type: 'p', validated: true, definition: 'PRIMARY KEY (template_id, version)' },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_roles_check',
        definition: { type: 'c', validated: true, definition: "CHECK (jsonb_typeof(roles) = 'object'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_sha256_check',
        definition: { type: 'c', validated: true, definition: "CHECK (sha256 ~ '^[a-f0-9]{64}$'::text)" },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_template_id_fkey',
        definition: {
            type: 'f',
            validated: true,
            definition: 'FOREIGN KEY (template_id) REFERENCES project_templates(id) ON DELETE CASCADE',
        },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_template_id_request_key_key',
        definition: { type: 'u', validated: true, definition: 'UNIQUE (template_id, request_key)' },
    },
    {
        kind: 'constraint',
        id: 'project_template_versions.project_template_versions_version_check',
        definition: { type: 'c', validated: true, definition: 'CHECK (version > 0)' },
    },
    {
        kind: 'constraint',
        id: 'project_templates.project_templates_head_version_check',
        definition: { type: 'c', validated: true, definition: 'CHECK (head_version >= 0)' },
    },
    {
        kind: 'constraint',
        id: 'project_templates.project_templates_key_check',
        definition: {
            type: 'c',
            validated: true,
            definition: "CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text AND length(key) <= 64)",
        },
    },
    {
        kind: 'constraint',
        id: 'project_templates.project_templates_key_key',
        definition: { type: 'u', validated: true, definition: 'UNIQUE (key)' },
    },
    {
        kind: 'constraint',
        id: 'project_templates.project_templates_pkey',
        definition: { type: 'p', validated: true, definition: 'PRIMARY KEY (id)' },
    },
    {
        kind: 'function',
        id: 'neurocenter_template_immutable()',
        definition: { definitionMd5: 'f988f651077481714b3f61043c54ecd6' },
    },
    {
        kind: 'index',
        id: 'project_template_requests_pkey',
        definition: {
            ready: true,
            valid: true,
            definition:
                'CREATE UNIQUE INDEX project_template_requests_pkey ON project_template_requests USING btree (actor, request_key)',
        },
    },
    {
        kind: 'index',
        id: 'project_template_versions_created',
        definition: {
            ready: true,
            valid: true,
            definition:
                'CREATE INDEX project_template_versions_created ON project_template_versions USING btree (template_id, version DESC)',
        },
    },
    {
        kind: 'index',
        id: 'project_template_versions_pkey',
        definition: {
            ready: true,
            valid: true,
            definition:
                'CREATE UNIQUE INDEX project_template_versions_pkey ON project_template_versions USING btree (template_id, version)',
        },
    },
    {
        kind: 'index',
        id: 'project_template_versions_template_id_request_key_key',
        definition: {
            ready: true,
            valid: true,
            definition:
                'CREATE UNIQUE INDEX project_template_versions_template_id_request_key_key ON project_template_versions USING btree (template_id, request_key)',
        },
    },
    {
        kind: 'index',
        id: 'project_templates_key_key',
        definition: {
            ready: true,
            valid: true,
            definition: 'CREATE UNIQUE INDEX project_templates_key_key ON project_templates USING btree (key)',
        },
    },
    {
        kind: 'index',
        id: 'project_templates_pkey',
        definition: {
            ready: true,
            valid: true,
            definition: 'CREATE UNIQUE INDEX project_templates_pkey ON project_templates USING btree (id)',
        },
    },
    {
        kind: 'table',
        id: 'project_template_requests',
        definition: { kind: 'r', persistence: 'p' },
    },
    {
        kind: 'table',
        id: 'project_template_versions',
        definition: { kind: 'r', persistence: 'p' },
    },
    {
        kind: 'table',
        id: 'project_templates',
        definition: { kind: 'r', persistence: 'p' },
    },
    {
        kind: 'trigger',
        id: 'project_template_versions.neurocenter_template_immutable',
        definition: {
            enabled: 'O',
            definition:
                'CREATE TRIGGER neurocenter_template_immutable BEFORE DELETE OR UPDATE ON project_template_versions FOR EACH ROW EXECUTE FUNCTION neurocenter_template_immutable()',
        },
    },
];
