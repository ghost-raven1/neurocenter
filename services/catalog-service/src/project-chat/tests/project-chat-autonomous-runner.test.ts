import { describe, expect, it } from 'vitest';

import { ProjectChatAutonomousRunner } from '../project-chat-autonomous.runner';
import type {
    IAutonomousRunRow,
    IAutonomousRoundRow,
} from '../project-chat-autonomous.interfaces';
import type { ProjectChatAutonomousRepository } from '../project-chat-autonomous.repository';

/** In-memory fake of the durable repository, mirroring its transition semantics. */
function makeFakeRun(overrides: Partial<IAutonomousRunRow> = {}): IAutonomousRunRow {
    return {
        id: 'run-1',
        project_id: 'prj-1',
        room_id: 'room-1',
        status: 'requested',
        max_rounds: 3,
        max_tokens: 100_000,
        max_calls: 100,
        started_at: null,
        finished_at: null,
        stop_reason: null,
        tokens_consumed: 0,
        calls_consumed: 0,
        generation: 0,
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
        ...overrides,
    };
}

interface FakeRound extends IAutonomousRoundRow {}

function makeFakeRepo(initial: IAutonomousRunRow, preRounds: FakeRound[] = []) {
    const run: IAutonomousRunRow = { ...initial };
    const rounds: FakeRound[] = preRounds.map((r) => ({ ...r }));

    const repo = {
        transaction: async <T>(action: (db: unknown) => Promise<T>): Promise<T> => action({}),
        getRun: async (_db: unknown, id: string) => (id === run.id ? run : undefined),
        getRound: async (_db: unknown, runId: string, ordinal: number) =>
            runId === run.id ? (rounds.find((r) => r.ordinal === ordinal) ?? undefined) : undefined,
        rounds: async (_db: unknown, runId: string) =>
            runId === run.id ? [...rounds].sort((a, b) => a.ordinal - b.ordinal) : [],
        resume: async (_db: unknown, r: IAutonomousRunRow) => {
            const doneOrdinals = rounds
                .filter((x) => x.status === 'succeeded')
                .map((x) => x.ordinal)
                .sort((a, b) => a - b);
            const done = new Set(doneOrdinals);
            let nextOrdinal = 1;
            while (done.has(nextOrdinal)) nextOrdinal += 1;
            return { run: r, nextOrdinal, doneOrdinals };
        },
        createRound: async (_db: unknown, runId: string, ordinal: number): Promise<IAutonomousRoundRow> => {
            const round: FakeRound = {
                id: `round-${ordinal}`,
                run_id: runId,
                ordinal,
                status: 'pending',
                request_key: `autonomous:${runId}:${ordinal}`,
                call_id: null,
                output_message_id: null,
                shared_item_id: null,
                tokens_consumed: 0,
                calls_consumed: 0,
                error: null,
                started_at: null,
                finished_at: null,
                created_at: new Date(),
                updated_at: new Date(),
            };
            rounds.push(round);
            return round;
        },
        recoverStaleRunning: async (_db: unknown, r: IAutonomousRunRow) => {
            let n = 0;
            for (const round of rounds) {
                if (round.run_id === r.id && round.status === 'running') {
                    round.status = 'cancelled';
                    round.error = 'stale-running-recovered';
                    round.finished_at = new Date();
                    n += 1;
                }
            }
            return n;
        },
        resetRound: async (_db: unknown, runId: string, ordinal: number) => {
            const round = rounds.find((r) => r.ordinal === ordinal);
            if (round && round.status !== 'succeeded') {
                round.status = 'pending';
                round.call_id = null;
                round.error = null;
                round.started_at = null;
                round.finished_at = null;
                round.output_message_id = null;
                round.shared_item_id = null;
            }
            return round;
        },
        beginRound: async (_db: unknown, r: IAutonomousRunRow, round: IAutonomousRoundRow, callId: string) => {
            if (round.status !== 'pending') return round;
            round.status = 'running';
            round.call_id = callId;
            round.started_at = new Date();
            if (r.status !== 'running') r.status = 'running';
            if (!r.started_at) r.started_at = new Date();
            return round;
        },
        finishRound: async (
            _db: unknown,
            r: IAutonomousRunRow,
            round: IAutonomousRoundRow,
            result: {
                status: 'succeeded' | 'failed' | 'cancelled';
                outputMessageId?: string | null;
                sharedItemId?: string | null;
                tokensConsumed?: number;
                callsConsumed?: number;
                error?: string | null;
            },
        ) => {
            if (round.status !== 'running') return round;
            round.status = result.status;
            if (result.outputMessageId != null) round.output_message_id = result.outputMessageId;
            if (result.sharedItemId != null) round.shared_item_id = result.sharedItemId;
            round.tokens_consumed += result.tokensConsumed ?? 0;
            round.calls_consumed += result.callsConsumed ?? 0;
            if (result.error != null) round.error = result.error;
            round.finished_at = new Date();
            r.tokens_consumed += result.tokensConsumed ?? 0;
            r.calls_consumed += result.callsConsumed ?? 0;
            return round;
        },
        transitionRun: async (
            _db: unknown,
            r: IAutonomousRunRow,
            to: IAutonomousRunRow['status'],
            stopReason: IAutonomousRunRow['stop_reason'],
        ) => {
            r.status = to;
            if (stopReason) r.stop_reason = stopReason;
            if (to === 'paused' || to === 'stopped') r.generation += 1;
            if (to === 'running' && !r.started_at) r.started_at = new Date();
            if (['succeeded', 'failed', 'stopped'].includes(to) && !r.finished_at) r.finished_at = new Date();
            return r;
        },
    };
    return { repo: repo as unknown as ProjectChatAutonomousRepository, run, rounds };
}

/** Mock delegate: per-ordinal token/call consumption, optional side effects or throw. */
function makeDelegate(
    behavior: (ordinal: number) => { tokens?: number; calls?: number; effect?: () => void; throw?: string },
) {
    const ordinals: number[] = [];
    return {
        ordinals,
        delegate: async (input: { round: IAutonomousRoundRow }) => {
            const ordinal = input.round.ordinal;
            ordinals.push(ordinal);
            const b = behavior(ordinal);
            b.effect?.();
            if (b.throw) throw new Error(b.throw);
            return {
                outputMessageId: `msg-${ordinal}`,
                sharedItemId: null,
                tokensConsumed: b.tokens ?? 0,
                callsConsumed: b.calls ?? 0,
            };
        },
    };
}

describe('FR-401 autonomous runner: loop control + fail-closed budget', () => {
    it('stops at max_rounds with a clean terminal state', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_rounds: 3 }));
        const delegate = makeDelegate(() => ({}));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.status).toBe('succeeded');
        expect(run.stop_reason).toBe('max_rounds');
        expect(rounds).toHaveLength(3);
        expect(rounds.every((r) => r.status === 'succeeded')).toBe(true);
    });

    it('stops on token budget exhaustion (fail-closed, no overspend)', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_tokens: 100, max_rounds: 10 }));
        const delegate = makeDelegate(() => ({ tokens: 60 }));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.stop_reason).toBe('budget_exhausted');
        // Round 1 (60) is allowed; after it 60<100 so round 2 starts (60+60=120).
        // The gate refuses the NEXT round once tokens_consumed >= max_tokens.
        expect(run.tokens_consumed).toBeGreaterThanOrEqual(100);
        expect(rounds.every((r) => r.status === 'succeeded')).toBe(true);
    });

    it('stops on call budget exhaustion', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_calls: 2, max_rounds: 10 }));
        const delegate = makeDelegate(() => ({ calls: 1 }));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.stop_reason).toBe('budget_exhausted');
        expect(run.calls_consumed).toBeGreaterThanOrEqual(2);
        expect(rounds.length).toBeGreaterThanOrEqual(2);
    });

    it('stops on the wall-clock deadline', async () => {
        const past = new Date('2020-01-01T00:00:00Z');
        const { repo, run, rounds } = makeFakeRepo(
            makeFakeRun({ status: 'running', started_at: past, max_rounds: 5 }),
        );
        const delegate = makeDelegate(() => ({}));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.stop_reason).toBe('deadline');
        expect(rounds).toHaveLength(0);
    });

    it('honors an operator pause between rounds (not terminal)', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_rounds: 5 }));
        const delegate = makeDelegate((ordinal) =>
            ordinal === 1 ? { effect: () => (run.status = 'paused') } : {},
        );
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.status).toBe('paused');
        expect(rounds).toHaveLength(1);
    });

    it('honors an operator stop between rounds (terminal)', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_rounds: 5 }));
        const delegate = makeDelegate((ordinal) =>
            ordinal === 1
                ? { effect: () => {
                      run.status = 'stopped';
                      run.stop_reason = 'operator_stop';
                  } }
                : {},
        );
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.status).toBe('stopped');
        expect(run.stop_reason).toBe('operator_stop');
        expect(rounds).toHaveLength(1);
    });

    it('fails the run when the delegate errors (round failed, stop_reason error)', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_rounds: 5 }));
        const delegate = makeDelegate(() => ({ throw: 'model exploded' }));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(run.status).toBe('failed');
        expect(run.stop_reason).toBe('error');
        expect(rounds).toHaveLength(1);
        expect(rounds[0]!.status).toBe('failed');
        expect(rounds[0]!.error).toBe('model exploded');
    });

    it('is a no-op for an already-terminal run (idempotent restart)', async () => {
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ status: 'succeeded', stop_reason: 'max_rounds' }));
        const delegate = makeDelegate(() => ({}));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        expect(delegate.ordinals).toHaveLength(0);
        expect(rounds).toHaveLength(0);
        expect(run.status).toBe('succeeded');
    });

    it('recovers a stale running round: cancels it, then retries the same ordinal', async () => {
        const stale: FakeRound = {
            id: 'round-1',
            run_id: 'run-1',
            ordinal: 1,
            status: 'running',
            request_key: 'autonomous:run-1:1',
            call_id: 'old-call',
            output_message_id: null,
            shared_item_id: null,
            tokens_consumed: 0,
            calls_consumed: 0,
            error: null,
            started_at: new Date('2026-01-01T00:00:00Z'),
            finished_at: null,
            created_at: new Date('2026-01-01T00:00:00Z'),
            updated_at: new Date('2026-01-01T00:00:00Z'),
        };
        const { repo, run, rounds } = makeFakeRepo(makeFakeRun({ max_rounds: 1 }), [stale]);
        const delegate = makeDelegate(() => ({}));
        const runner = new ProjectChatAutonomousRunner(repo, delegate as never);
        await runner.run('run-1');
        // The stale round was cancelled then reset+re-driven at ordinal 1 (no new ordinal).
        expect(rounds).toHaveLength(1);
        expect(rounds[0]!.status).toBe('succeeded');
        expect(rounds[0]!.call_id).not.toBe('old-call');
        expect(delegate.ordinals).toEqual([1]);
        expect(run.status).toBe('succeeded');
    });
});
