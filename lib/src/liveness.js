/**
 * dsh-memory-neurode — session liveness.
 *
 * A stored turn carries the id of the session that produced it. That session
 * eventually stops existing (the user deletes the conversation), and it is
 * tempting to treat "the conversation is gone" as "the memory is worthless".
 * It is not, which is why this module only ever answers a factual question and
 * never decides what to do about it:
 *
 *   - the caller may DEMOTE the turn in ranking (host/dsh.ts does,
 *     `orphanDemoteFactor`);
 *   - the caller must never DELETE it on this signal alone. `~/.dsh/sessions`
 *     is a directory that can be synchronised, migrated to another drive or
 *     pruned wholesale; a single bad sweep would then classify every turn as
 *     orphaned at once, and a deletion driven by a directory listing is a
 *     data-loss event, not forgetting.
 *
 * Host-neutral on purpose: it imports nothing but `node:fs`/`node:path` and
 * takes both roots as arguments, so the DSH directory convention stays in the
 * adapter while the logic stays testable.
 */
import fs from "node:fs";
import path from "node:path";
/**
 * Which of the given ids have no session directory and no trash entry.
 *
 * Three states matter, and conflating them is the bug this exists to avoid:
 *
 *   live       a directory under `sessionsRoot` — the conversation is here
 *   trashed    a directory under `trashRoot` — deleted, but the user can undo
 *   gone       neither — the conversation is actually gone
 *
 * `trashed` is NOT `gone`: the delete is a soft delete (the file is moved
 * aside, not unlinked), so a user can restore the conversation. Counting it as
 * gone would make "delete a chat" cost its memories their weight even after
 * they restore it.
 *
 * Directory emptiness is deliberately NOT checked. A freshly created session
 * may still be filling up, and a false `live` only forgoes a demotion, while a
 * false `gone` would demote a conversation that is right there.
 *
 * Fails open: an unreadable `sessionsRoot` returns an empty set (nothing is
 * gone) rather than classifying everything as gone.
 */
export function findDeadSessions(known, sessionsRoot, trashRoot) {
    const ids = [...new Set(known)].filter((s) => typeof s === "string" && s.length > 0);
    if (ids.length === 0)
        return new Set();
    const alive = new Set();
    try {
        for (const workspace of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
            if (!workspace.isDirectory())
                continue;
            const dir = path.join(sessionsRoot, workspace.name);
            for (const session of fs.readdirSync(dir, { withFileTypes: true })) {
                if (session.isDirectory())
                    alive.add(session.name);
            }
        }
    }
    catch {
        return new Set();
    }
    // The delete plugin moves a session aside as `<timestamp>-<sessionId>`.
    const recoverable = new Set();
    try {
        for (const entry of fs.readdirSync(trashRoot)) {
            const m = /^\d{8}T\d{6}Z-(.+)$/.exec(entry);
            if (m?.[1])
                recoverable.add(m[1]);
        }
    }
    catch {
        // No trash directory = nothing recoverable; the live set above still protects.
    }
    return new Set(ids.filter((id) => !alive.has(id) && !recoverable.has(id)));
}
