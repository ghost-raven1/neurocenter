import { CURRENT_PROJECT_CHAT_SYSTEM_CALL_SCHEMA_CONTRACT } from './project-chat-system-call.schema-contract';

/** Migration68 physical facts measured on owned PostgreSQL16. */
export const PROJECT_CHAT_AUTONOMOUS_SCHEMA_CONTRACT = [
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.call_id",
    "definition": {
      "type": "text",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.calls_consumed",
    "definition": {
      "type": "integer",
      "default": "0",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.created_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": "now()",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.error",
    "definition": {
      "type": "text",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.finished_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.ordinal",
    "definition": {
      "type": "integer",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.output_message_id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.request_key",
    "definition": {
      "type": "text",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.run_id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.shared_item_id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.started_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.status",
    "definition": {
      "type": "text",
      "default": "pending",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.tokens_consumed",
    "definition": {
      "type": "bigint",
      "default": "0",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_rounds.updated_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": "now()",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.calls_consumed",
    "definition": {
      "type": "integer",
      "default": "0",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.created_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": "now()",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.finished_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.generation",
    "definition": {
      "type": "integer",
      "default": "0",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.max_calls",
    "definition": {
      "type": "integer",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.max_rounds",
    "definition": {
      "type": "integer",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.max_tokens",
    "definition": {
      "type": "bigint",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.project_id",
    "definition": {
      "type": "text",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.room_id",
    "definition": {
      "type": "uuid",
      "default": null,
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.started_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.status",
    "definition": {
      "type": "text",
      "default": "requested",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.stop_reason",
    "definition": {
      "type": "text",
      "default": null,
      "notNull": false
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.tokens_consumed",
    "definition": {
      "type": "bigint",
      "default": "0",
      "notNull": true
    }
  },
  {
    "kind": "column",
    "id": "project_chat_autonomous_runs.updated_at",
    "definition": {
      "type": "timestamp with time zone",
      "default": "now()",
      "notNull": true
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_calls_consumed_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (calls_consumed >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_ordinal_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (ordinal >= 1)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_pkey",
    "definition": {
      "type": "p",
      "validated": true,
      "definition": "PRIMARY KEY (id)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_request_key_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (request_key ~ '^[a-z0-9][a-z0-9:_-]{0,199}$'::text)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_request_key_key",
    "definition": {
      "type": "u",
      "validated": true,
      "definition": "UNIQUE (request_key)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_run_id_fkey",
    "definition": {
      "type": "f",
      "validated": true,
      "definition": "FOREIGN KEY (run_id) REFERENCES project_chat_autonomous_runs(id) ON DELETE CASCADE"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_run_id_ordinal_key",
    "definition": {
      "type": "u",
      "validated": true,
      "definition": "UNIQUE (run_id, ordinal)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_status_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (status = ANY (ARRAY['pending'::text, 'running'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text]))"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_rounds_tokens_consumed_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (tokens_consumed >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_calls_consumed_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (calls_consumed >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_generation_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (generation >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_max_calls_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (max_calls >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_max_rounds_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (max_rounds >= 1)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_max_tokens_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (max_tokens >= 0)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_pkey",
    "definition": {
      "type": "p",
      "validated": true,
      "definition": "PRIMARY KEY (id)"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_project_id_room_id_fkey",
    "definition": {
      "type": "f",
      "validated": true,
      "definition": "FOREIGN KEY (project_id, room_id) REFERENCES project_chat_rooms(project_id, id) ON DELETE CASCADE"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_status_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (status = ANY (ARRAY['requested'::text, 'running'::text, 'paused'::text, 'succeeded'::text, 'failed'::text, 'stopped'::text]))"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_stop_reason_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (stop_reason = ANY (ARRAY['max_rounds'::text, 'budget_exhausted'::text, 'deadline'::text, 'error'::text, 'operator_stop'::text]))"
    }
  },
  {
    "kind": "constraint",
    "id": "project_chat_autonomous_runs_tokens_consumed_check",
    "definition": {
      "type": "c",
      "validated": true,
      "definition": "CHECK (tokens_consumed >= 0)"
    }
  },
  {
    "kind": "index",
    "id": "project_chat_autonomous_rounds_request_key_key",
    "definition": {
      "ready": true,
      "valid": true,
      "definition": "CREATE UNIQUE INDEX project_chat_autonomous_rounds_request_key_key ON project_chat_autonomous_rounds USING btree (request_key)"
    }
  },
  {
    "kind": "index",
    "id": "project_chat_autonomous_rounds_run",
    "definition": {
      "ready": true,
      "valid": true,
      "definition": "CREATE INDEX project_chat_autonomous_rounds_run ON project_chat_autonomous_rounds USING btree (run_id, ordinal)"
    }
  },
  {
    "kind": "index",
    "id": "project_chat_autonomous_rounds_run_id_ordinal_key",
    "definition": {
      "ready": true,
      "valid": true,
      "definition": "CREATE UNIQUE INDEX project_chat_autonomous_rounds_run_id_ordinal_key ON project_chat_autonomous_rounds USING btree (run_id, ordinal)"
    }
  },
  {
    "kind": "index",
    "id": "project_chat_autonomous_runs_room",
    "definition": {
      "ready": true,
      "valid": true,
      "definition": "CREATE INDEX project_chat_autonomous_runs_room ON project_chat_autonomous_runs USING btree (project_id, room_id, created_at DESC)"
    }
  },
  {
    "kind": "table",
    "id": "project_chat_autonomous_rounds",
    "definition": {
      "kind": "r",
      "persistence": "p"
    }
  },
  {
    "kind": "table",
    "id": "project_chat_autonomous_runs",
    "definition": {
      "kind": "r",
      "persistence": "p"
    }
  }
];

export const CURRENT_PROJECT_CHAT_AUTONOMOUS_SCHEMA_CONTRACT = [
  ...CURRENT_PROJECT_CHAT_SYSTEM_CALL_SCHEMA_CONTRACT,
  ...PROJECT_CHAT_AUTONOMOUS_SCHEMA_CONTRACT
];
