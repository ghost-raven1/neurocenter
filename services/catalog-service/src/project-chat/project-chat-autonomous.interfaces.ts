/**
 * FR-401 (prj-12, entry 12): autonomous-rounds durable state interfaces.
 *
 * An autonomous run is a BOUNDED loop of rounds on a project-chat room
 * (mode='autonomous'). Each round's state is durable: the engine can stop,
 * crash, or be paused, and resume from the last checkpoint without repeating
 * finished work (idempotency). Context is never carried in memory between
 * rounds — every round reassembles its input from durable sources (room
 * history incl. previous round outputs, FR-309 shared items, project context,
 * per-agent learning), so an operator intervention (a durable message) is
 * picked up by the next round automatically.
 *
 * Row types (`IAutonomousRunRow`/`IAutonomousRoundRow`) are snake_case and map
 * 1:1 to the migration-68 columns (the codebase convention: `SELECT *` rows).
 */

/** Lifecycle of an autonomous run. */
export type TAutonomousRunStatus =
    | 'requested'
    | 'running'
    | 'paused'
    | 'succeeded'
    | 'failed'
    | 'stopped';

/** Lifecycle of a single round within a run. */
export type TAutonomousRoundStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** Why the run stopped (terminal reasons). */
export type TAutonomousStopReason =
    | 'max_rounds'
    | 'budget_exhausted'
    | 'deadline'
    | 'error'
    | 'operator_stop';

/**
 * A durable autonomous run on a room (migration 68). The run is the budget +
 * stopping authority; rounds are the checkpoints. snake_case = DB row.
 */
export interface IAutonomousRunRow {
    id: string;
    project_id: string;
    room_id: string;
    status: TAutonomousRunStatus;
    /** Effective round budget (room maxRounds clamped to the global cap). */
    max_rounds: number;
    /** Hard token budget for the whole run (model-token-quotas enforced). */
    max_tokens: number;
    /** Hard model-call budget for the whole run. */
    max_calls: number;
    started_at: string | Date | null;
    finished_at: string | Date | null;
    /** Terminal reason (set when status becomes terminal). */
    stop_reason: TAutonomousStopReason | null;
    /** Total tokens consumed across finished rounds. */
    tokens_consumed: number;
    /** Total model calls consumed across finished rounds. */
    calls_consumed: number;
    /** Monotonic generation for pause/stop handover (bumped on pause/stop). */
    generation: number;
    created_at: string | Date;
    updated_at: string | Date;
}

/**
 * A durable round: the checkpoint the engine resumes from (migration 68).
 * `request_key` makes a round idempotent — a round whose output already
 * exists is a no-op on restart (never re-dispatched). snake_case = DB row.
 */
export interface IAutonomousRoundRow {
    id: string;
    run_id: string;
    /** 1-based ordinal of the round within the run. */
    ordinal: number;
    status: TAutonomousRoundStatus;
    /** Idempotency key: `<runId>:<ordinal>`; a finished round is never re-run. */
    request_key: string;
    /** The model call that produced this round (null when not dispatched). */
    call_id: string | null;
    /** The durable message row the round wrote into the room (null until done). */
    output_message_id: string | null;
    /** FR-309 shared item the round emitted (null when none). */
    shared_item_id: string | null;
    /** Tokens consumed by this round's model call(s). */
    tokens_consumed: number;
    /** Model calls consumed by this round. */
    calls_consumed: number;
    error: string | null;
    started_at: string | Date | null;
    finished_at: string | Date | null;
    created_at: string | Date;
    updated_at: string | Date;
}

/** The resume view of a run: where the engine continues from. */
export interface IAutonomousRunResume {
    run: IAutonomousRunRow;
    /** The next round ordinal to attempt (1 when none started). */
    nextOrdinal: number;
    /** The ordinals that finished successfully (ascending). */
    doneOrdinals: number[];
}

/**
 * The context-reassembly input for a round: the durable sources a round
 * reads to build its model input. Parameterized by the round ordinal and the
 * room's intervention queue — never an in-memory hand-off.
 */
export interface IAutonomousRoundContext {
    projectId: string;
    roomId: string;
    runId: string;
    ordinal: number;
    /** Messages after the previous round's output (interventions included). */
    sinceMessageId: string | null;
}

/** The operator control actions the run accepts (checkpoint boundaries). */
export type TAutonomousControl = 'pause' | 'stop' | 'resume';
