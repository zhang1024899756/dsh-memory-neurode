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
export declare function findDeadSessions(known: Iterable<string>, sessionsRoot: string, trashRoot: string): Set<string>;
