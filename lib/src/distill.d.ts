import type { Db } from "./db.js";
import type { MemKind } from "./types.js";
export interface DistillOptions {
    /** Where project-scoped memories land. null/omitted = skip project scope. */
    projectDir?: string | null;
    /** Where global-scoped memories land. null/omitted = skip global scope. */
    globalDir?: string | null;
    /** Which kinds are promotable. Defaults to note/skill/decision/project. */
    kinds?: MemKind[];
    /** Only promote a memory whose decayed strength is >= this. */
    minStrength?: number;
}
export interface DistillResult {
    written: number;
    /** File already held exactly these bytes — an idempotent no-op, not a loss. */
    skipped: number;
    /**
     * Nodes dropped because their scope had no output directory configured.
     * Reported separately from `skipped`: a node that is silently un-promotable
     * because of configuration is a bug the caller must be able to see, while a
     * byte-identical file is normal operation.
     */
    noDir: number;
    /** Nodes held back by minStrength (not yet worth promoting). */
    tooWeak: number;
}
export declare function distill(db: Db, options?: DistillOptions): DistillResult;
