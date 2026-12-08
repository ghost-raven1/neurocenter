/**
 * FR-401 (prj-12, entry 12): durable autonomous-rounds run/round store (migration 68).
 *
 * An autonomous run is a BOUNDED loop of rounds on a project-chat room
 * (mode='autonomous', migration 67). The run row is the budget + stopping
 * authority; the round rows are the checkpoints the engine resumes from.
 * Idempotency: a round's request_key is unique, so a finished round is a
 * no-op on restart (never re-dispatched). Context is never carried in memory
 * between rounds — each round reassembles its input from durable sources
 * (room history, FR-309 shared items, project context, per-agent learning),
 * so an operator intervention (a durable message) is picked up by the next
 * round automatically.
 *
 * Version-neutral additive SQL; ROOT owns contiguous migration registration
 * and reset classification.
 */
export const PROJECT_CHAT_AUTONOMOUS_SCHEMA_SQL = `
CREATE TABLE project_chat_autonomous_runs (
  id uuid NOT NULL,
  project_id text NOT NULL,
  room_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','running','paused','succeeded','failed','stopped')),
  max_rounds integer NOT NULL CHECK(max_rounds >= 1),
  max_tokens bigint NOT NULL CHECK(max_tokens >= 0),
  max_calls integer NOT NULL CHECK(max_calls >= 0),
  started_at timestamptz,
  finished_at timestamptz,
  stop_reason text CHECK(stop_reason IN ('max_rounds','budget_exhausted','deadline','error','operator_stop')),
  tokens_consumed bigint NOT NULL DEFAULT 0 CHECK(tokens_consumed >= 0),
  calls_consumed integer NOT NULL DEFAULT 0 CHECK(calls_consumed >= 0),
  generation integer NOT NULL DEFAULT 0 CHECK(generation >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(id),
  FOREIGN KEY(project_id,room_id) REFERENCES project_chat_rooms(project_id,id) ON DELETE CASCADE
);
CREATE INDEX project_chat_autonomous_runs_room ON project_chat_autonomous_runs(project_id,room_id,created_at DESC);
CREATE TABLE project_chat_autonomous_rounds (
  id uuid NOT NULL,
  run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK(ordinal >= 1),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed','cancelled')),
  request_key text NOT NULL CHECK(request_key ~ '^[a-z0-9][a-z0-9:_-]{0,199}$'),
  call_id text,
  output_message_id uuid,
  shared_item_id uuid,
  tokens_consumed bigint NOT NULL DEFAULT 0 CHECK(tokens_consumed >= 0),
  calls_consumed integer NOT NULL DEFAULT 0 CHECK(calls_consumed >= 0),
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(id),
  UNIQUE(run_id,ordinal),
  UNIQUE(request_key),
  FOREIGN KEY(run_id) REFERENCES project_chat_autonomous_runs(id) ON DELETE CASCADE
);
CREATE INDEX project_chat_autonomous_rounds_run ON project_chat_autonomous_rounds(run_id,ordinal);
`;
