/**
 * FR-401 (prj-12, entry 12): autonomous-rounds limits.
 *
 * An autonomous run is a BOUNDED loop of rounds on a project-chat room
 * (mode='autonomous', entry 11). It differs from the two existing engines:
 *   - ProjectChatRunner is message-driven: one user message -> one resolution
 *     cycle, then it stops. It does not continue on its own.
 *   - chat-discussion is message-anchored: bounded multi-phase (planning ->
 *     contributions -> summary) WITHIN a single user message.
 *
 * An autonomous run keeps producing rounds WITHOUT a new user message until a
 * hard stop:
 *   - max_rounds reached (per-dialog limit, capped by globalMaxRounds),
 *   - budget exhaustion (tokens / calls / time),
 *   - operator pause or stop,
 *   - an error (fail-closed).
 *
 * Budget is NOT a new system. Tokens go through the existing model-token-quotas
 * ledger (reserve/claim/finish); calls and time are the per-run caps here.
 * Every value below is a HARD cap, enforced fail-closed (NFR-6): a round that
 * would exceed a cap is refused, never "quietly overspent". Defaults are the
 * run-level budget; a room may lower (never raise) maxRounds.
 */
export const AUTONOMOUS_LIMITS = Object.freeze({
    /** Default rounds per autonomous run (per-dialog; the room may lower it). */
    maxRounds: 5,
    /** Hard cap on rounds per run regardless of the per-dialog setting. */
    globalMaxRounds: 20,
    /** Hard cap on the total token budget for one run (model-token-quotas enforced). */
    maxTokens: 200_000,
    /** Hard cap on the total number of model calls for one run. */
    maxCalls: 40,
    /** Hard cap on the wall-clock duration of one run. */
    deadlineMs: 30 * 60 * 1000,
    /** Per-round deadline; a round that overruns is aborted (fail-closed). */
    roundMs: 60 * 1000,
    /** Reserve subtracted from the remaining deadline for fair per-round budgeting. */
    reserveMs: 2000,
    /** Max bytes of a single round's output (parity with DISCUSSION_LIMITS.outputBytes). */
    outputBytes: 16384,
});

export type TAutonomousLimits = typeof AUTONOMOUS_LIMITS;

/** The effective per-run budget: the room's maxRounds clamped to the global cap. */
export function effectiveMaxRounds(roomMaxRounds: number | null | undefined): number {
    const base =
        roomMaxRounds === null || roomMaxRounds === undefined ? AUTONOMOUS_LIMITS.maxRounds : roomMaxRounds;
    if (!Number.isInteger(base) || base < 1) return AUTONOMOUS_LIMITS.maxRounds;
    return Math.min(base, AUTONOMOUS_LIMITS.globalMaxRounds);
}
