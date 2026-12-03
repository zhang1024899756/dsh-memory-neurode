/**
 * Real-hot-layer verification for semantic synapses.
 *
 * Opens the live memory database (running the v3 migration on first use),
 * infers synapses between memories that mean similar things, and reports the
 * real distribution so the thresholds can be judged against data instead of
 * the defaults being taken on faith.
 */
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { openDb } from "./lib/src/db.js";
import { buildSemanticEdges } from "./lib/src/synapses.js";
import { countEdgesByRelation, edgeBetween } from "./lib/src/store.js";
import { semanticSearch } from "./lib/src/vectors.js";

const require = createRequire(import.meta.url);
const dbPath = path.join(os.homedir(), ".dsh/memory-neurode/memory.db");
const db = openDb(dbPath);

const schema = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
const sigRow = db.prepare("SELECT signature, count(*) c FROM node_vectors GROUP BY signature").all();
console.log(`db       : ${dbPath}`);
console.log(`schema   : v${schema}`);
console.log(`vectors  : ${sigRow.map((r) => `${r.signature}=${r.c}`).join(" ") || "none"}`);
console.log(`edges    : ${JSON.stringify(countEdgesByRelation(db))}`);

const signature = sigRow[0]?.signature;
if (!signature) { console.log("no vector space; nothing to infer"); process.exit(0); }

const before = countEdgesByRelation(db)[   "semantic"] ?? 0;
const result = buildSemanticEdges(db, { signature });
console.log("\n--- pass ---");
console.log(JSON.stringify(result, null, 2));

const after = countEdgesByRelation(db)["semantic"] ?? 0;
console.log(`semantic edges: ${before} -> ${after}`);
console.log(`byRelation    : ${JSON.stringify(countEdgesByRelation(db))}`);

const rows = db.prepare(
  `SELECT e.weight, e.node_version,
          f.title AS ftitle, t.title AS ttitle
   FROM edges e JOIN nodes f ON f.id = e.from_id JOIN nodes t ON t.id = e.to_id
   WHERE e.relation = 'semantic' ORDER BY e.weight DESC`,
).all();
console.log(`\n--- ${rows.length} inferred synapses (strongest first) ---`);
for (const r of rows.slice(0, 12)) {
  console.log(`  ${r.weight.toFixed(2)}  ${r.ftitle.slice(0, 34)}  <->  ${r.ttitle.slice(0, 34)}`);
}
if (rows.length > 12) console.log(`  ... ${rows.length - 12} more`);

// Degree audit: the published cap must actually hold on the live graph.
const degrees = db.prepare(
  `SELECT id, (SELECT count(*) FROM edges e WHERE e.relation='semantic' AND (e.from_id=n.id OR e.to_id=n.id)) d
   FROM nodes n`,
).all();
const maxDegree = degrees.reduce((m, r) => Math.max(m, r.d), 0);
const isolated = degrees.filter((r) => r.d === 0).length;
console.log(`\ndegree: max=${maxDegree} isolated=${isolated}/${degrees.length}`);
console.log(`scanned ledger: ${db.prepare("SELECT count(*) c FROM semantic_scans").get().c} rows`);

// A second pass must be a no-op on the live layer.
const again = buildSemanticEdges(db, { signature });
console.log(`second pass: considered=${again.considered} linked=${again.linked} remaining=${again.remaining}`);
