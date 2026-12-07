import type { Pool } from 'pg';
import { CATALOG_SCHEMA_FACTS_SQL } from '../database/schema-catalog';
import { PROJECT_TEMPLATE_SCHEMA_CONTRACT } from './project-template.schema-contract';

export const PROJECT_TEMPLATE_SCHEMA_ISSUES_SQL = `WITH expected AS (
   SELECT * FROM jsonb_to_recordset($project_template_schema_contract$${JSON.stringify(PROJECT_TEMPLATE_SCHEMA_CONTRACT)}$project_template_schema_contract$)
   AS objects(kind text,id text,definition jsonb)
  ),actual AS (${CATALOG_SCHEMA_FACTS_SQL})
  SELECT expected.kind||':'||expected.id AS issue FROM expected LEFT JOIN actual USING(kind,id)
  WHERE actual.definition IS DISTINCT FROM expected.definition ORDER BY expected.kind,expected.id`;

export const PROJECT_TEMPLATE_SCHEMA_ASSERT_SQL = `DO $verify_project_template$ DECLARE missing text; BEGIN
   SELECT string_agg(issue,', ') INTO missing FROM (${PROJECT_TEMPLATE_SCHEMA_ISSUES_SQL} LIMIT 10) issues;
   IF missing IS NOT NULL THEN RAISE EXCEPTION 'Project template schema is incomplete or incompatible: %',missing; END IF;
END $verify_project_template$;`;

/** Readiness compares the full physical contract, including immutable version provenance. */
export async function assertProjectTemplateSchema(db: Pick<Pool, 'query'>): Promise<void> {
    const { rows } = await db.query<{ issue: string }>(PROJECT_TEMPLATE_SCHEMA_ISSUES_SQL);
    if (rows.length)
        throw new Error(
            'Схема шаблонов проектов не готова или несовместима: ' +
                rows
                    .slice(0, 10)
                    .map((row) => row.issue)
                    .join(', '),
        );
}
