import { randomUUID } from 'node:crypto';

import { AUTONOMOUS_LIMITS, type TAutonomousLimits } from './project-chat-autonomous.constants';
import {
    type IAutonomousRunRow,
    type IAutonomousRoundRow,
    type IAutonomousRoundContext,
    type TAutonomousStopReason,
} from './project-chat-autonomous.interfaces';
import { ProjectChatAutonomousRepository } from './project-chat-autonomous.repository';

/**
 * The delegation port: one autonomous round -> a durable round output.
 *
 * The concrete delegate reuses the project's proven delegation path
 * (IProjectChatInference / dispatch / model-token-quotas) and manages its own
 * database connection. The runner only enforces the RUN-LEVEL budget
 * (fail-closed) and the loop control; the platform per-user token quota is
 * enforced at dispatch by the delegate.
 */
export interface IAutonomousRoundDelegate {
    delegate(input: {
        worker: string;
        run: IAutonomousRunRow;
        round: IAutonomousRoundRow;
        context: IAutonomousRoundContext;
        signal: AbortSignal;
    }): Promise<{
        outputMessageId: string | null;
        sharedItemId: string | null;
        tokensConsumed: number;
        callsConsumed: number;
    }>;
}

/** The loop's decision for the next round. */
interface IAutonomousGate {
    stop?: TAutonomousStopReason;
    pause?: boolean;
}

/**
 * FR-401 (prj-12, entry 12): the autonomous-rounds loop controller.
 *
 * Short transactions serialize run state; inference (the delegate) never holds
 * a connection or row lock. The loop reads durable state, decides
 * continue/pause/stop, delegates one round, and accumulates the run-level
 * budget. Every stop condition is fail-closed (NFR-6): a round that would
 * exceed a cap is refused, never "quietly overspent". Context is never carried
 * in memory — each round reassembles from durable sources via the delegate, so
 * an operator intervention is picked up by the next round.
 *
 * Crash recovery: on start, a stale 'running' round (the process died mid-
 * delegate) is cancelled so the round is not double-billed; the unique
 * request_key keeps a finished round a no-op on restart.
 */
export class ProjectChatAutonomousRunner {
    constructor(
        private readonly autonomous: ProjectChatAutonomousRepository,
        private readonly delegate: IAutonomousRoundDelegate,
        private readonly limits: TAutonomousLimits = AUTONOMOUS_LIMITS,
        private readonly now: () => number = () => Date.now(),
    ) {}

    /** Drive one autonomous run to a terminal (or paused) state. */
    async run(runId: string, worker: string = 'autonomous'): Promise<void> {
        // Crash recovery: cancel a stale running round left by a dead process.
        await this.autonomous.transaction(async (db) => {
            const run = await this.autonomous.getRun(db, runId);
            if (!run) return;
            if (['succeeded', 'failed', 'stopped'].includes(run.status)) return;
            await this.autonomous.recoverStaleRunning(db, run);
        });

        for (;;) {
            const step = await this.autonomous.transaction(async (db) => {
                let run = await this.autonomous.getRun(db, runId);
                if (!run) throw new Error('Автономный запуск не найден.');
                if (['succeeded', 'failed', 'stopped', 'paused'].includes(run.status)) return { done: true as const };

                const resume = await this.autonomous.resume(db, run);
                const gate = this.gate(run, resume.nextOrdinal);
                if (gate.pause) {
                    run = await this.autonomous.transitionRun(db, run, 'paused');
                    return { done: true as const };
                }
                if (gate.stop) {
                    run = await this.autonomous.transitionRun(db, run, this.terminalFor(gate.stop), gate.stop);
                    return { done: true as const };
                }

                if (run.status !== 'running') run = await this.autonomous.transitionRun(db, run, 'running');
                const existing = await this.autonomous.getRound(db, run.id, resume.nextOrdinal);
                const round =
                    existing && existing.status !== 'succeeded'
                        ? (await this.autonomous.resetRound(db, run.id, resume.nextOrdinal))!
                        : await this.autonomous.createRound(db, run.id, resume.nextOrdinal);
                const begun = await this.autonomous.beginRound(db, run, round, randomUUID());
                return { done: false as const, run, round: begun };
            });
            if (step.done) return;

            const context: IAutonomousRoundContext = {
                projectId: step.run.project_id,
                roomId: step.run.room_id,
                runId: step.run.id,
                ordinal: step.round.ordinal,
                sinceMessageId: null,
            };
            const deadline =
                (step.run.started_at ? new Date(step.run.started_at).getTime() : this.now()) +
                this.limits.deadlineMs;
            const signal = AbortSignal.timeout(Math.max(1, deadline - this.now()));

            let result;
            try {
                result = await this.delegate.delegate({
                    worker,
                    run: step.run,
                    round: step.round,
                    context,
                    signal,
                });
            } catch (error) {
                await this.autonomous.transaction(async (db) => {
                    const run = (await this.autonomous.getRun(db, runId))!;
                    await this.autonomous.finishRound(db, run, step.round, {
                        status: 'failed',
                        error: error instanceof Error ? error.message : 'unknown',
                    });
                    await this.autonomous.transitionRun(db, run, 'failed', 'error');
                });
                return;
            }

            await this.autonomous.transaction(async (db) => {
                const run = (await this.autonomous.getRun(db, runId))!;
                await this.autonomous.finishRound(db, run, step.round, {
                    status: 'succeeded',
                    outputMessageId: result.outputMessageId,
                    sharedItemId: result.sharedItemId,
                    tokensConsumed: result.tokensConsumed,
                    callsConsumed: result.callsConsumed,
                });
            });
        }
    }

    /**
     * The fail-closed gate: refuse the next round when the run is out of budget
     * or the operator has paused/stopped. Control is honored first (an operator
     * stop always wins), then the run-level caps.
     */
    private gate(run: IAutonomousRunRow, nextOrdinal: number): IAutonomousGate {
        if (run.status === 'paused') return { pause: true };
        if (run.status === 'stopped') return { stop: 'operator_stop' };
        if (nextOrdinal > run.max_rounds) return { stop: 'max_rounds' };
        if (run.tokens_consumed >= run.max_tokens) return { stop: 'budget_exhausted' };
        if (run.calls_consumed >= run.max_calls) return { stop: 'budget_exhausted' };
        const started = run.started_at ? new Date(run.started_at).getTime() : this.now();
        if (this.now() - started > this.limits.deadlineMs) return { stop: 'deadline' };
        return {};
    }

    private terminalFor(reason: TAutonomousStopReason): 'succeeded' | 'stopped' | 'failed' {
        if (reason === 'error') return 'failed';
        if (reason === 'operator_stop') return 'stopped';
        return 'succeeded';
    }
}
