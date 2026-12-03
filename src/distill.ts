/**
 * dsh-memory-neurode — distillation.
 *
 * The hot layer (SQLite) is a buffer; Markdown is the human-viewable truth.
 * distill promotes the knowledge that survived — i.e. whose decayed strength
 * cleared minStrength — out of the buffer and into plain .md files that a
 * human can read, grep, and git-diff.
 *
 *   memory strength  →  the "worth promoting" signal (a tie-in with the
 *                       forgetting curve: barely-used notes stay in the buffer
 *                       and fade, well-used knowledge slowly crystallises)
 *   idempotent write →  a stable .md whose bytes change only when the memory
 *                       itself changed, so git diff stays clean across runs
 *   scope split      →  project notes into projectDir, global notes into
 *                       globalDir; session is ephemeral and never promoted
 */
import { createRequire } from "node:module";
import type { Db } from "./db.js";
import { listNodes, strength } from "./store.js";
import type { MemKind, NodeRecord } from "./types.js";

const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const path = createRequire(import.meta.url)("node:path") as typeof import("node:path");

const DEFAULT_KINDS: MemKind[] = ["note", "skill", "decision", "project"];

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

/** A filename-safe human-readable slug from a title. */
function sanitize(title: string): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
  return cleaned || "untitled";
}

/**
 * Stable Markdown: metadata in an HTML comment, then a plain H1 + body.
 * No timestamps, no access counts — those change every touch and would turn
 * every distill run into a git-diff storm. The bytes change only when the
 * memory's content changes.
 */
function renderMarkdown(node: NodeRecord): string {
  const meta = `<!-- id: ${node.id} · kind: ${node.kind} · scope: ${node.scope} -->`;
  const body = node.body.trim();
  return `# ${node.title}\n\n${meta}\n\n${body}\n`;
}

/** Write only when the bytes actually changed. Returns true on write. */
function writeIfChanged(file: string, content: string): boolean {
  try {
    if (fs.readFileSync(file, "utf8") === content) return false;
  } catch {
    /* file does not exist — write it */
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  return true;
}

export function distill(db: Db, options: DistillOptions = {}): DistillResult {
  const kinds = options.kinds?.length ? options.kinds : DEFAULT_KINDS;
  const minStrength = options.minStrength ?? 0;
  const result: DistillResult = { written: 0, skipped: 0, noDir: 0, tooWeak: 0 };

  const nodes = listNodes(db, { kinds });
  for (const node of nodes) {
    let dir: string | null = null;
    if (node.scope === "global") dir = options.globalDir ?? null;
    else if (node.scope === "project") dir = options.projectDir ?? null;
    else continue; // session is ephemeral — never promoted

    if (!dir) {
      // Counted, not swallowed: an unconfigured scope is a hole the caller can
      // see and fix, unlike a byte-identical file which is business as usual.
      result.noDir++;
      continue;
    }
    if (minStrength > 0 && strength(node) < minStrength) {
      result.tooWeak++;
      continue;
    }

    const file = path.join(dir, node.kind, `${sanitize(node.title)}.md`);
    if (writeIfChanged(file, renderMarkdown(node))) result.written++;
    else result.skipped++;
  }

  return result;
}