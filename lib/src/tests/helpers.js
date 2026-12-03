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
import { l2Normalize } from "../embed.js";
export const CONCEPT_DIMENSIONS = 4;
export function conceptEmbedder() {
    const table = [
        { keywords: ["重启", "重载", "reload", "restart", "生效"], vector: [1, 0, 0, 0] },
        { keywords: ["插件", "plugin", "扩展"], vector: [0, 1, 0, 0] },
        { keywords: ["记忆", "memory", "回忆", "召回"], vector: [0, 0, 1, 0] },
        { keywords: ["天气", "散步", "weather"], vector: [0, 0, 0, 1] },
    ];
    return {
        provider: "hash",
        signature: "test:concept",
        dimensions: CONCEPT_DIMENSIONS,
        async embed(texts) {
            return texts.map((text) => {
                const lower = text.toLowerCase();
                const vec = new Float32Array(CONCEPT_DIMENSIONS);
                for (const entry of table) {
                    if (entry.keywords.some((keyword) => lower.includes(keyword.toLowerCase()))) {
                        for (let i = 0; i < CONCEPT_DIMENSIONS; i++)
                            vec[i] += entry.vector[i];
                    }
                }
                return l2Normalize(vec);
            });
        },
    };
}
/** An endpoint that is down: every embed() rejects, as a dead HTTP provider does. */
export function throwingEmbedder() {
    return {
        provider: "http",
        signature: "test:broken",
        dimensions: CONCEPT_DIMENSIONS,
        async embed() {
            throw new Error("connection refused");
        },
    };
}
