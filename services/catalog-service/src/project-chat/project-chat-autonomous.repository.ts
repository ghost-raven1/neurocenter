import { ConflictException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

import {
    type TAutonomousRunStatus,
    type TAutonomousRoundStatus,
    type TAutonomousStopReason,
    type IAutonomousRunRow,
    type IAutonomousRoundRow,
    type IAutonomousRunResume,
} from './project-chat-autonomous.interfaces';

/**
 * FR-401 (prj-12, entry 12): durable autonomous-rounds run/round repository.
 *
 * Short transactions serialize run state; inference never holds a connection
 * or row lock. A round is a checkpoint: `beginRound`/`finishRound` are
 * conditional (optimistic-concurrency) updates, and the unique `request_key`
 * makes a finished round a no-op on restart (idempotency). The run row is the
 * budget + stopping authority; rounds accumulate their consumption into it on
 * finish.
 */
export class ProjectChatAutonomousRepository {
    constructor(readonly pool: Pool) {}

    async transaction<T>(action: (db: PoolClient) => Promise<T>): Promise<T> {
        const db = await this.pool.connect();
        let discard = false;
        try {
            await db.query('BEGIN');
            const result = await action(db);
            await db.query('COMMIT');
            return result;
        } catch (error) {
            try {
                await db.query('ROLLBACK');
            } catch {
                discard = true;
            }
            throw error;
        } finally {
            db.release(discard);
        }
    }

    /** Create a new run. The caller supplies the effective (clamped) budget. */
    async createRun(
        projectId: string,
        roomId: string,
        budget: { maxRounds: number; maxTokens: number; maxCalls: number },
    ): Promise<IAutonomousRunRow> {
        const id = randomUUID();
        return this.transaction(async (db) => {
            const { rows } = await db.query<IAutonomousRunRow>(
                `INSERT INTO project_chat_autonomous_runs
                    (id, project_id, room_id, status, max_rounds, max_tokens, max_calls)
                 VALUES ($1,$2,$3,'requested',$4,$5,$6)
                 RETURNING *`,
                [id, projectId, roomId, budget.maxRounds, budget.maxTokens, budget.maxCalls],
            );
            return rows[0]!;
        });
    }

    async getRun(db: PoolClient, runId: string): Promise<IAutonomousRunRow | undefined> {
        const { rows } = await db.query<IAutonomousRunRow>(
            'SELECT * FROM project_chat_autonomous_runs WHERE id=$1',
            [runId],
        );
        return rows[0];
    }

    /** The room's active (non-terminal) run, most recently created first. */
    async activeRun(db: PoolClient, projectId: string, roomId: string): Promise<IAutonomousRunRow | undefined> {
        const { rows } = await db.query<IAutonomousRunRow>(
            `SELECT * FROM project_chat_autonomous_runs
             WHERE project_id=$1 AND room_id=$2 AND status IN ('requested','running','paused')
             ORDER BY created_at DESC LIMIT 1`,
            [projectId, roomId],
        );
        return rows[0];
    }

    /**
     * Create a round within the caller's transaction (no nested transaction).
     * The unique `request_key` makes a repeated create for the same ordinal a
     * conflict, which the runner treats as "already started" (idempotent).
     */
    async createRound(db: PoolClient, runId: string, ordinal: number): Promise<IAutonomousRoundRow> {
        const id = randomUUID();
        const requestKey = `autonomous:${runId}:${ordinal}`;
        const { rows } = await db.query<IAutonomousRoundRow>(
            `INSERT INTO project_chat_autonomous_rounds
                (id, run_id, ordinal, status, request_key)
             VALUES ($1,$2,$3,'pending',$4)
             RETURNING *`,
            [id, runId, ordinal, requestKey],
        );
        return rows[0]!;
    }

    async getRound(db: PoolClient, runId: string, ordinal: number): Promise<IAutonomousRoundRow | undefined> {
        const { rows } = await db.query<IAutonomousRoundRow>(
            'SELECT * FROM project_chat_autonomous_rounds WHERE run_id=$1 AND ordinal=$2',
            [runId, ordinal],
        );
        return rows[0];
    }

    async rounds(db: PoolClient, runId: string): Promise<IAutonomousRoundRow[]> {
        const { rows } = await db.query<IAutonomousRoundRow>(
            'SELECT * FROM project_chat_autonomous_rounds WHERE run_id=$1 ORDER BY ordinal',
            [runId],
        );
        return rows;
    }

    /**
     * The resume view: where the engine continues from. nextOrdinal is the
     * smallest ordinal not yet succeeded (a failed/cancelled round is retried
     * at the same ordinal, never skipped); doneOrdinals lists finished rounds.
     */
    async resume(db: PoolClient, run: IAutonomousRunRow): Promise<IAutonomousRunResume> {
        const list = await this.rounds(db, run.id);
        const doneOrdinals = list
            .filter((round) => round.status === 'succeeded')
            .map((round) => round.ordinal)
            .sort((a, b) => a - b);
        const done = new Set(doneOrdinals);
        let nextOrdinal = 1;
        while (done.has(nextOrdinal)) nextOrdinal += 1;
        return { run, nextOrdinal, doneOrdinals };
    }

    /**
     * Cancel stale 'running' rounds (the process died mid-delegate). Idempotent:
     * a round already terminal is untouched. Returns the number cancelled.
     */
    async recoverStaleRunning(db: PoolClient, run: IAutonomousRunRow): Promise<number> {
        const { rowCount } = await db.query(
            `UPDATE project_chat_autonomous_rounds
             SET status='cancelled', error='stale-running-recovered', finished_at=now(), updated_at=now()
             WHERE run_id=$1 AND status='running'`,
            [run.id],
        );
        return rowCount ?? 0;
    }

    /**
     * Reset a non-succeeded round to 'pending' so it can be re-driven at the
     * same ordinal (crash recovery / retry). A succeeded round is never reset
     * (idempotency: its output is durable and must not be re-billed).
     */
    async resetRound(
        db: PoolClient,
        runId: string,
        ordinal: number,
    ): Promise<IAutonomousRoundRow | undefined> {
        await db.query(
            `UPDATE project_chat_autonomous_rounds
             SET status='pending', call_id=NULL, error=NULL, started_at=NULL, finished_at=NULL,
                 output_message_id=NULL, shared_item_id=NULL, updated_at=now()
             WHERE run_id=$1 AND ordinal=$2 AND status<>'succeeded'`,
            [runId, ordinal],
        );
        return this.getRound(db, runId, ordinal);
    }

    /**
     * Begin a round (pending -> running), recording the dispatched call.
     * Idempotent: a round already running/finished is returned as-is, never
     * re-dispatched. Throws when the run is no longer resumable.
     */
    async beginRound(
        db: PoolClient,
        run: IAutonomousRunRow,
        round: IAutonomousRoundRow,
        callId: string,
    ): Promise<IAutonomousRoundRow> {
        if (round.status !== 'pending') return round;
        const { rows } = await db.query<IAutonomousRoundRow>(
            `UPDATE project_chat_autonomous_rounds
             SET status='running', call_id=$3, started_at=now(), updated_at=now()
             WHERE id=$1 AND status='pending'
             RETURNING *`,
            [round.id, run.id, callId],
        );
        if (!rows[0]) {
            const current = await this.getRound(db, run.id, round.ordinal);
            if (current) return current;
            throw new ConflictException('Раунд уже остановлен или завершен.');
        }
        await db.query(
            "UPDATE project_chat_autonomous_runs SET status='running', started_at=COALESCE(started_at,now()), updated_at=now() WHERE id=$1",
            [run.id],
        );
        return rows[0];
    }

    /** Finish a round (running -> terminal), accumulating consumption into the run. */
    async finishRound(
        db: PoolClient,
        run: IAutonomousRunRow,
        round: IAutonomousRoundRow,
        result: {
            status: Extract<TAutonomousRoundStatus, 'succeeded' | 'failed' | 'cancelled'>;
            outputMessageId?: string | null;
            sharedItemId?: string | null;
            tokensConsumed?: number;
            callsConsumed?: number;
            error?: string | null;
        },
    ): Promise<IAutonomousRoundRow> {
        const { rows } = await db.query<IAutonomousRoundRow>(
            `UPDATE project_chat_autonomous_rounds
             SET status=$3,
                 output_message_id=COALESCE($4, output_message_id),
                 shared_item_id=COALESCE($5, shared_item_id),
                 tokens_consumed=tokens_consumed + $6,
                 calls_consumed=calls_consumed + $7,
                 error=$8,
                 finished_at=now(),
                 updated_at=now()
             WHERE id=$1 AND status='running'
             RETURNING *`,
            [
                round.id,
                run.id,
                result.status,
                result.outputMessageId ?? null,
                result.sharedItemId ?? null,
                result.tokensConsumed ?? 0,
                result.callsConsumed ?? 0,
                result.error ?? null,
            ],
        );
        const finished = rows[0];
        if (!finished) {
            const current = await this.getRound(db, run.id, round.ordinal);
            if (current) return current;
            throw new ConflictException('Раунд уже остановлен или завершен.');
        }
        await db.query(
            `UPDATE project_chat_autonomous_runs
             SET tokens_consumed=tokens_consumed + $2,
                 calls_consumed=calls_consumed + $3,
                 updated_at=now()
             WHERE id=$1`,
            [run.id, result.tokensConsumed ?? 0, result.callsConsumed ?? 0],
        );
        return finished;
    }

    /**
     * Transition the run to a new status, bumping generation on pause/stop so
     * a stale engine handover is detected. Returns the updated run.
     */
    async transitionRun(
        db: PoolClient,
        run: IAutonomousRunRow,
        to: TAutonomousRunStatus,
        stopReason: TAutonomousStopReason | null = null,
    ): Promise<IAutonomousRunRow> {
        const { rows } = await db.query<IAutonomousRunRow>(
            `UPDATE project_chat_autonomous_runs
             SET status=$2,
                 stop_reason=COALESCE($3, stop_reason),
                 finished_at=CASE WHEN $2 IN ('succeeded','failed','stopped') THEN now() ELSE finished_at END,
                 generation=generation + CASE WHEN $2 IN ('paused','stopped') THEN 1 ELSE 0 END,
                 updated_at=now()
             WHERE id=$1
             RETURNING *`,
            [run.id, to, stopReason],
        );
        if (!rows[0]) throw new NotFoundException('Автономный запуск не найден.');
        return rows[0];
    }
}
