/**
 * Tests for the embedding boundary (src/embed.ts).
 *
 * The HTTP provider is exercised against a real local socket rather than a
 * stubbed `fetch`, because the thing that breaks in production is the wire
 * format (OpenAI `data[].embedding` vs Ollama `embeddings[][]`), the URL join,
 * and the non-200 path — none of which a mocked fetch would prove.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { HASH_DIMENSIONS, cosine, createEmbedder, decodeVector, embedText, embeddingsUrl, encodeVector, l2Normalize, semanticEnabled, } from "../embed.js";
test("hash embedder: deterministic, normalised, no network", async () => {
    const a = await createEmbedder({ provider: "hash" });
    const b = await createEmbedder({ provider: "hash" });
    assert.ok(a && b);
    const [va] = await a.embed(["重启插件后记忆图谱为空"]);
    const [vb] = await b.embed(["重启插件后记忆图谱为空"]);
    assert.equal(va.length, HASH_DIMENSIONS);
    assert.deepEqual([...va], [...vb]);
    const norm = Math.sqrt([...va].reduce((sum, x) => sum + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-6, `expected unit vector, got norm ${norm}`);
});
test("hash embedder: near-duplicate text outscores an unrelated sentence", async () => {
    const embedder = await createEmbedder({ provider: "hash" });
    assert.ok(embedder);
    const [query, near, far] = await embedder.embed([
        "插件重载之后记忆图谱显示为空",
        "记忆图谱在插件重载后显示为空",
        "今天天气很好适合出门散步",
    ]);
    assert.ok(cosine(query, near) > cosine(query, far));
});
test("hash embedder: honours configured dimensions and rejects a degenerate width", async () => {
    const small = await createEmbedder({ provider: "hash", dimensions: 64 });
    assert.ok(small);
    const [vec] = await small.embed(["abc"]);
    assert.equal(vec.length, 64);
    const floored = await createEmbedder({ provider: "hash", dimensions: 1 });
    assert.ok(floored);
    assert.equal(floored.dimensions, 32, "dimensions are clamped to a usable minimum");
});
test("vector codec: round-trips, and survives an unaligned subarray", () => {
    const vec = Float32Array.from([1, -0.5, 3.25, 0]);
    const bytes = encodeVector(vec);
    assert.equal(bytes.length, vec.length * 4);
    assert.deepEqual([...decodeVector(bytes)], [...vec]);
    // A BLOB handed over by SQLite can start at an arbitrary byte offset; a naive
    // Float32Array view over it throws RangeError, which is why decodeVector copies.
    const shifted = new Uint8Array(bytes.length + 1);
    shifted.set(bytes, 1);
    assert.deepEqual([...decodeVector(shifted.subarray(1))], [...vec]);
});
test("cosine: orthogonality, identity and zero vectors", () => {
    const a = l2Normalize(Float32Array.from([1, 0]));
    const b = l2Normalize(Float32Array.from([0, 1]));
    assert.equal(cosine(a, a), 1);
    assert.ok(Math.abs(cosine(a, b)) < 1e-9);
    assert.equal(cosine(new Float32Array(2), a), 0);
});
test("embedText: title first, body capped, empty body handled", () => {
    assert.equal(embedText({ title: "t", body: "" }), "t");
    assert.equal(embedText({ title: "t", body: "b" }), "t\nb");
    const long = embedText({ title: "t", body: "x".repeat(100) }, 10);
    assert.equal(long.length, 10);
});
test("embeddingsUrl: appends /v1 exactly once", () => {
    assert.equal(embeddingsUrl("http://127.0.0.1:11434"), "http://127.0.0.1:11434/v1/embeddings");
    assert.equal(embeddingsUrl("http://127.0.0.1:11434/"), "http://127.0.0.1:11434/v1/embeddings");
    assert.equal(embeddingsUrl("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/v1/embeddings");
    assert.equal(embeddingsUrl("http://host/v1/"), "http://host/v1/embeddings");
    assert.equal(embeddingsUrl("https://api.example.com/v1/embeddings"), "https://api.example.com/v1/embeddings");
});
test("http provider: OpenAI-shaped response is parsed and normalised", async () => {
    let seenBody = null;
    let seenAuth;
    const server = createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
            seenBody = JSON.parse(raw);
            seenAuth = req.headers.authorization;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                data: seenBody.input.map((_text, index) => ({ embedding: [index + 1, 2, 3], index })),
            }));
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
        const embedder = await createEmbedder({
            provider: "http",
            model: "bge-m3",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "secret-token",
            dimensions: 3,
        });
        assert.ok(embedder);
        const vectors = await embedder.embed(["one", "two"]);
        assert.equal(vectors.length, 2);
        assert.equal(vectors[0].length, 3);
        assert.equal(embedder.dimensions, 3);
        // Normalised on the way out: [1,2,3] -> unit length.
        const norm = Math.sqrt([...vectors[0]].reduce((sum, x) => sum + x * x, 0));
        assert.ok(Math.abs(norm - 1) < 1e-6);
        assert.equal(seenBody.model, "bge-m3");
        assert.deepEqual(seenBody.input, ["one", "two"]);
        assert.equal(seenBody.dimensions, 3);
        assert.equal(seenAuth, "Bearer secret-token");
    }
    finally {
        await new Promise((resolve) => server.close(() => resolve()));
    }
});
test("http provider: Ollama-native {embeddings:[[...]]} shape is accepted", async () => {
    const server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embeddings: [[0, 4], [3, 0]] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
        const embedder = await createEmbedder({ provider: "http", model: "nomic-embed-text", baseUrl: `http://127.0.0.1:${port}` });
        assert.ok(embedder);
        const vectors = await embedder.embed(["a", "b"]);
        assert.equal(vectors.length, 2);
        assert.ok(Math.abs(vectors[0][1] - 1) < 1e-6);
    }
    finally {
        await new Promise((resolve) => server.close(() => resolve()));
    }
});
test("http provider: non-200 surfaces a message the caller can degrade on", async () => {
    const server = createServer((_req, res) => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("model not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
        const embedder = await createEmbedder({ provider: "http", model: "x", baseUrl: `http://127.0.0.1:${port}` });
        assert.ok(embedder);
        await assert.rejects(() => embedder.embed(["a"]), /500/);
    }
    finally {
        await new Promise((resolve) => server.close(() => resolve()));
    }
});
test("createEmbedder: off by default, rejects misconfiguration", async () => {
    assert.equal(await createEmbedder({}), null);
    assert.equal(await createEmbedder({ provider: "none" }), null);
    assert.equal(await createEmbedder({ provider: "off" }), null);
    await assert.rejects(() => createEmbedder({ provider: "http" }), /baseUrl/);
    await assert.rejects(() => createEmbedder({ provider: "http", baseUrl: "http://x" }), /model/);
    await assert.rejects(() => createEmbedder({ provider: "bogus" }), /unknown embedding.provider/);
});
test("semanticEnabled: only a real provider turns the path on", () => {
    assert.equal(semanticEnabled({}), false);
    assert.equal(semanticEnabled({ provider: null }), false);
    assert.equal(semanticEnabled({ provider: "none" }), false);
    assert.equal(semanticEnabled({ provider: "hash" }), true);
    assert.equal(semanticEnabled({ provider: "http" }), true);
});
