/**
 * dsh-memory-neurode — shared vocabulary.
 *
 * Everything here is host-neutral on purpose: no Cordis types, no DSH types,
 * no OpenClaw types. The engine must run under a bare Node process with only
 * `node:sqlite`, which is what makes the multi-host adapters (DSH / MCP / REST)
 * thin.
 */
/**
 * Relation tag for a synapse inferred from *vector similarity* rather than
 * from co-activation.
 *
 * It is deliberately a separate relation instead of a weight on
 * "coactivated", because the two carry different evidence:
 *
 *   coactivated  "these two were actually recalled together"  (behavioural)
 *   semantic     "these two mean similar things"               (inferred)
 *
 * Behavioural evidence is earned; inference is a hypothesis. Keeping the tag
 * lets recall explain which one it used, lets the viewer draw them
 * differently, and lets a semantic edge that is later reinforced by genuine
 * co-activation graduate into a normal synapse without losing its history.
 */
export const SEMANTIC_RELATION = "semantic";
export const DEFAULT_CONFIG = {
    enabled: true,
    captureEnabled: true,
    takeoverEnabled: true,
    freshTurnCount: 5,
    recallMaxNodes: 6,
    expandDepth: 1,
    retentionDays: 0,
    /**
     * Write-side value gate: a turn is archived only when its question carries at
     * least this much content after particles and status verbs are stripped.
     * 3 keeps 「点击会话按钮，还是退出了团队工作台」(13) and 「还是404」(3), and
     * drops 「已经重启了」(0) and 「继续，刚才重启了下」(1).
     */
    minTurnChars: 3,
    projectRoot: null,
    embedding: { provider: null, model: null },
    hebbianEnabled: true,
    spreadDecay: 0.5,
    /** 0 disables the curve. At 0.05 an unrecalled memory survives ≈133 days. */
    strengthFloor: 0.05,
    /** Turns forget faster: an unrecalled turn is gone after ≈30 days. */
    turnStrengthFloor: 0.19,
};
