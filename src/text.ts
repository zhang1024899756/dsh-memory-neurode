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
export const PARTICLE_RE =
  /继续|接着|然后|刚才|现在|已经|还是|一下|我们|我|你|了|的|呢|吗|啊|吧|嗯|好|可以|谢谢|收到|明白|没问题|ok|成功|重启|刷新|重装/g;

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
export function questionContentLength(question: string): number {
  return String(question)
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .replace(PARTICLE_RE, "").length;
}

/**
 * The write-side value gate.
 *
 * 3 is the floor because that is where the real corpus separates cleanly: on
 * this profile's 61 turns the threshold drops 17 contentless turns (28%) and
 * every surviving turn at exactly 3 is a real one — 「还是404」keeps its code,
 * while 「继续，刚才重启了下」is left with a single character.
 */
export function passesWriteGate(question: string, minChars = 3): boolean {
  return questionContentLength(question) >= minChars;
}

// ─── term index ──────────────────────────────────────────────────────────────

/**
 * How much of a body is worth indexing.
 *
 * Not a routine truncation: it exists so one pathological node — a pasted
 * log, a 100 KB answer — cannot put a six-figure row count into the index on
 * its own. At 8000 characters a real turn is fully covered, and a body that
 * long has its least retrievable content in the tail anyway.
 */
export const BODY_TERM_LIMIT = 8000;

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
export function cjkBigrams(text: string): string[] {
  const out: string[] = [];
  for (const run of String(text).match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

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
export function termsOf(title: string, body: string): TermEntry[] {
  const out: TermEntry[] = [];
  for (const term of new Set(cjkBigrams(title))) out.push({ term, field: "title" });
  for (const term of new Set(cjkBigrams(body.slice(0, BODY_TERM_LIMIT)))) {
    out.push({ term, field: "body" });
  }
  return out;
}

/**
 * The two index documents for a node, deduplicated and space-separated.
 *
 * This is the form FTS5 stores: one document per field, each a bag of bigrams.
 * Deduplication is not just an optimisation here — FTS5 records a position per
 * occurrence, and a word repeated 40 times in an answer would cost 40 positions
 * to say what one says.
 */
export function termsText(title: string, body: string): { title: string; body: string } {
  return {
    title: [...new Set(cjkBigrams(title))].join(" "),
    body: [...new Set(cjkBigrams(String(body).slice(0, BODY_TERM_LIMIT)))].join(" "),
  };
}

/** True when a token is pure Han and therefore has a bigram index. */
export function isCjkToken(token: string): boolean {
  return /^[\p{Script=Han}]+$/u.test(token);
}