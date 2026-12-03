/**
 * Proves the two halves are joined on the LIVE hot layer: lexical recall (no
 * embeddings at all) must reach memories that share no literal token with the
 * query by hopping inferred semantic synapses.
 *
 * Reports every inferred edge it can reach and how many of them survive into
 * the final result, so "the edge exists" and "the edge is used" are measured
 * separately.
 */
import os from "node:os";
import path from "node:path";
import { openDb } from "./lib/src/db.js";
import { recall } from "./lib/src/recall.js";
import { getNode } from "./lib/src/store.js";

const db = openDb(path.join(os.homedir(), ".dsh/memory-neurode/memory.db"));
const edges = db.prepare(
  `SELECT from_id, to_id, weight FROM edges WHERE relation='semantic' ORDER BY weight DESC`,
).all();
console.log(`inferred edges: ${edges.length}\n`);

let reached = 0, attempted = 0;
const samples = [];
for (const edge of edges) {
  const a = getNode(db, edge.from_id), b = getNode(db, edge.to_id);
  const query = a.title.slice(0, 14);
  const off = recall(db, query, { limit: 8, expandDepth: 0, hebbian: false });
  const on = recall(db, query, { limit: 8, expandDepth: 1, hebbian: false });
  if (off.some((h) => h.node.id === b.id)) continue; // explainable without a hop
  attempted++;
  const hop = on.find((h) => h.node.id === b.id);
  if (hop) {
    reached++;
    if (samples.length < 6) {
      samples.push({ w: edge.weight, via: hop.via, from: a.title.slice(0, 30), to: b.title.slice(0, 30) });
    }
  }
}

console.log(`pairs whose partner is NOT a lexical hit: ${attempted}`);
console.log(`of those, reached through a semantic hop: ${reached}`);
if (attempted > 0) console.log(`reachable share: ${((reached / attempted) * 100).toFixed(0)}%\n`);
for (const s of samples) {
  console.log(`  w=${s.w.toFixed(2)} [${s.via}]`);
  console.log(`    ${s.from}  ->  ${s.to}`);
}
