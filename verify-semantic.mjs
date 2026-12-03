/**
 * Live verification of the semantic path, end to end, over the real HTTP
 * service. Run with a throwaway database:
 *
 *   node verify-semantic.mjs <dbPath>
 *
 * It deliberately picks a query that the lexical path cannot match (the query
 * token is not a substring of any stored text) but whose character n-grams
 * overlap heavily, so the difference between the two answers is the semantic
 * ranker and nothing else.
 */
import { openDb } from "./lib/index.js";
import { createMemoryApi } from "./lib/src/api.js";
import { createEmbedder } from "./lib/src/embed.js";
import { startRestServer } from "./lib/host/rest.js";

const dbPath = process.argv[2];
if (!dbPath) throw new Error("usage: node verify-semantic.mjs <dbPath>");

const db = openDb(dbPath);
const embedder = await createEmbedder({ provider: "hash" });
const api = createMemoryApi({
  db,
  dbPath,
  getEmbedder: async () => embedder,
  semantic: { weight: 0.6, minScore: 0.2, rrfK: 60 },
  maintenance: { retentionDays: 0, strengthFloor: 0.05, distillMinStrength: 0 },
});

const server = await startRestServer({ api, host: "127.0.0.1", port: 0 });
const post = (path, body) =>
  fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => r.json());

try {
  await post("/notes", {
    title: "重新加载插件之后记忆图谱才刷新",
    body: "顺序是 reload 再重启宿主进程",
  });
  await post("/notes", { title: "今天天气很好", body: "适合出门散步" });

  const lexical = await post("/search", { query: "插件重加载", semantic: false });
  const hybrid = await post("/search", { query: "插件重加载" });

  console.log("query:", "插件重加载");
  console.log("lexical-only hits :", lexical.hits.map((h) => `${h.title} [${h.via}]`));
  console.log("hybrid hits       :", hybrid.hits.map((h) => `${h.title} [${h.via}]`));
  console.log("hybrid semantic   :", hybrid.semantic);
  console.log("vectors           :", JSON.stringify(api.vectorCounts()));

  const semanticOnly = hybrid.hits.filter((h) => h.via === "vector");
  console.log(
    semanticOnly.length > 0 && lexical.hits.length === 0
      ? "PASS: semantic ranking surfaced a memory the lexical path could not reach"
      : "NOTE: lexical path already answered; semantic contributed nothing extra",
  );
} finally {
  await server.close();
  db.close();
}