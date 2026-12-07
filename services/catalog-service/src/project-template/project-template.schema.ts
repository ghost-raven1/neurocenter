/** Migration 64: project templates (FR-102) — org-level, main-admin lifecycle, immutable versions. */
export const PROJECT_TEMPLATE_SCHEMA_SQL = `
CREATE TABLE project_templates (
 id UUID PRIMARY KEY,
 key TEXT NOT NULL CHECK(key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(key)<=64),
 head_version INTEGER NOT NULL DEFAULT 0 CHECK(head_version>=0),
 archived_at TIMESTAMPTZ,
 created_by TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(key));
CREATE TABLE project_template_versions (
 template_id UUID NOT NULL REFERENCES project_templates(id) ON DELETE CASCADE,
 version INTEGER NOT NULL CHECK(version>0),
 catalog JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(catalog)='object'),
 knowledge JSONB NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(knowledge)='array'),
 roles JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(roles)='object'),
 sha256 TEXT NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 request_key UUID NOT NULL,
 created_by TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(template_id,version),
 UNIQUE(template_id,request_key));
CREATE INDEX project_template_versions_created ON project_template_versions(template_id,version DESC);
CREATE TABLE project_template_requests (
 actor TEXT NOT NULL,
 request_key UUID NOT NULL,
 request_hash TEXT NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 result JSONB NOT NULL CHECK(jsonb_typeof(result)='object'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(actor,request_key));
CREATE FUNCTION neurocenter_template_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  RAISE EXCEPTION 'Project template versions are immutable';
 END IF;
 IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
  RAISE EXCEPTION 'Project template versions are immutable';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER neurocenter_template_immutable BEFORE UPDATE OR DELETE ON project_template_versions
 FOR EACH ROW EXECUTE FUNCTION neurocenter_template_immutable();
`;
