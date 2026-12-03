/**
 * Shared test doubles.
 *
 * Real embedding output cannot be asserted on in a unit test — it changes with
 * every model version — but the *plumbing* can, and that is what these tests
 * are for. `conceptEmbedder` maps declared concepts to fixed directions, so
 * "重启" and "重载" land in nearly the same place while an unrelated sentence
 * does not. It deliberately shares no characters between those two phrasings:
 * the point is to prove the semantic path can find something the lexical path
 * cannot.
 */
import { type Embedder } from "../embed.js";
export declare const CONCEPT_DIMENSIONS = 4;
export declare function conceptEmbedder(): Embedder;
/** An endpoint that is down: every embed() rejects, as a dead HTTP provider does. */
export declare function throwingEmbedder(): Embedder;
