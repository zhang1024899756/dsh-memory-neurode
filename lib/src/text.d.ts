/**
 * Text-value judgements shared by the write gate, the injection gate, the
 * collector, and the term index.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * The collector (store.ts) needs to know whether a turn's question carried any
 * content, but store.ts is the bottom of the dependency graph — recall.ts
 * already imports it, so importing back would be a cycle. These three helpers
 * have no dependencies of their own, which makes them the natural bottom.
 *
 * Segmentation lives here too because two layers need it and neither may
 * import the other: db.ts has to backfill existing rows during migration, and
 * store.ts has to maintain the same index on every write. Putting the cut in
 * either one would make the other impossible to reach from the bottom.
 */
/** Particles, status verbs and connectives that carry no reusable information. */
export declare const PARTICLE_RE: RegExp;
/**
 * How much content a question carries: characters left after stripping
 * particles, punctuation and status verbs.
 *
 * Length itself is the wrong write-side signal. The old gate compared
 * `question + answer` against a floor, and an answer is always long, so no
 * turn could ever fail it — 「继续，刚才重启了下」was archived 43 times. This
 * counts only what the user actually asked for.
 *
 * A deliberately simpler judgement than the recall-side self-match test: that
 * one only inspects an opener, which is safe there because it is the second of
 * two gates. As the sole write-side filter it would misfire — 「继续优化写侧
 * 价值门」opens with an imperative and is still a real question. This looks at
 * what remains after the whole utterance is reduced to its content words.
 */
export declare function questionContentLength(question: string): number;
/**
 * The write-side value gate.
 *
 * 3 is the floor because that is where the real corpus separates cleanly: on
 * this profile's 61 turns the threshold drops 17 contentless turns (28%) and
 * every surviving turn at exactly 3 is a real one — 「还是404」keeps its code,
 * while 「继续，刚才重启了下」is left with a single character.
 */
export declare function passesWriteGate(question: string, minChars?: number): boolean;
/**
 * How much of a body is worth indexing.
 *
 * Not a routine truncation: it exists so one pathological node — a pasted
 * log, a 100 KB answer — cannot put a six-figure row count into the index on
 * its own. At 8000 characters a real turn is fully covered, and a body that
 * long has its least retrievable content in the tail anyway.
 */
export declare const BODY_TERM_LIMIT = 8000;
/**
 * Every CJK bigram in a text, in order, including duplicates.
 *
 * WHY BIGRAMS AND NOT A DICTIONARY
 * --------------------------------
 * A dictionary segmenter would give real words, but it is a data file, a
 * versioning question and a correctness cliff, for a query pattern that is
 * two characters wide. Bigrams are the same unit that already solves the
 * three-character case: a substring is recoverable from its bigrams without
 * knowing where the words are, which is all a short query needs.
 *
 * A one-character run yields nothing: a single hanzi matches so much of the
 * corpus that it is not evidence of anything, and the LIKE path already
 * covers it.
 */
export declare function cjkBigrams(text: string): string[];
export type TermField = "title" | "body";
export interface TermEntry {
    term: string;
    field: TermField;
}
/**
 * The index rows a node contributes: title bigrams and body bigrams, tagged
 * with the field they came from.
 *
 * The field tag is what lets a hit be scored the way `search()` already
 * scores it — a title hit weighs double a body hit — without re-reading and
 * re-testing the node's text on every query. It is also why deduplication has
 * to be per field rather than global: the same bigram in both places is two
 * facts, and collapsing them would silently drop the title weighting.
 */
export declare function termsOf(title: string, body: string): TermEntry[];
/**
 * The two index documents for a node, deduplicated and space-separated.
 *
 * This is the form FTS5 stores: one document per field, each a bag of bigrams.
 * Deduplication is not just an optimisation here — FTS5 records a position per
 * occurrence, and a word repeated 40 times in an answer would cost 40 positions
 * to say what one says.
 */
export declare function termsText(title: string, body: string): {
    title: string;
    body: string;
};
/** True when a token is pure Han and therefore has a bigram index. */
export declare function isCjkToken(token: string): boolean;
