/**
 * dsh-memory-neurode — document import.
 *
 * WHY THIS EXISTS
 * ---------------
 * The hot layer holds what the agent learned while working; a knowledge base
 * holds what a human already wrote down and wants the agent to keep. They want
 * different shapes. A memory is one indivisible conclusion. A handbook is a
 * container with pieces, and recall has to be able to land on one piece
 * without injecting the whole book.
 *
 * WHY TEXT ONLY
 * -------------
 * This engine runs on `node:sqlite` and nothing else — that is the whole
 * dependency story. Reading a PDF, a `.docx` or an image needs a parser, and
 * every parser is a dependency the project has deliberately refused. The
 * formats below are the ones `readFile` alone reads *correctly*, so those are
 * what this module claims. Anything else is rejected with a reason the caller
 * can act on, rather than imported as mojibake.
 */
import fs from "node:fs";
import path from "node:path";
import { contentHash } from "./db.js";

/** Extensions this module is willing to read as UTF-8 text. */
const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".text",
  ".json",
  ".jsonc",
  ".json5",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".csv",
  ".tsv",
  ".log",
  ".rst",
  ".org",
  ".tex",
  ".html",
  ".htm",
  ".xml",
  ".css",
  ".scss",
  ".less",
  // Source code is text too, and "how does this project do X" is one of the
  // most useful things a knowledge base can answer.
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".sql",
  ".lua",
  ".r",
  ".scala",
  ".vue",
  ".svelte",
]);

/** A document bigger than this is a database to query, not a memory to inject. */
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

/** Above this the import would spend minutes writing rows nobody asked for. */
export const MAX_DOCUMENT_CHUNKS = 2000;

export function isTextExtension(ext: string): boolean {
  return TEXT_EXTENSIONS.has(ext.toLowerCase());
}

export interface ReadDocumentResult {
  text: string;
  bytes: number;
  hash: string;
  ext: string;
  name: string;
  /** Absolute path — the identity a re-import is matched on. */
  path: string;
}

/**
 * Read one local text file.
 *
 * Throws with a message that says what to do instead — a caller importing a PDF
 * should learn that this build cannot read it, not get a silent empty import.
 */
export function readTextDocument(filePath: string): ReadDocumentResult {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (!isTextExtension(ext)) {
    throw new Error(
      `cannot import ${ext || "a file without an extension"} as text: this build reads UTF-8 text formats only ` +
        `(markdown, plain text, source code, json/yaml/toml/csv). PDF and Office files need a parser, which would ` +
        `make this a dependency-bearing plugin.`,
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`cannot read ${resolved}: no such file`);
  }
  if (!stat.isFile()) throw new Error(`cannot import ${resolved}: not a regular file`);
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new Error(
      `cannot import ${resolved}: ${stat.size} bytes exceeds the ${MAX_DOCUMENT_BYTES}-byte limit. ` +
        `A knowledge base entry is something recall may inject, not a corpus to page through.`,
    );
  }
  const buffer = fs.readFileSync(resolved);
  // A NUL byte in the first 8 KiB is the cheapest reliable "this is binary"
  // signal, and it catches the renamed-file case an extension check misses.
  const probe = buffer.subarray(0, 8192);
  if (probe.includes(0)) {
    throw new Error(`cannot import ${resolved}: the file contains binary data (NUL bytes), not UTF-8 text.`);
  }
  const text = buffer.toString("utf8");
  if (!text.trim()) throw new Error(`cannot import ${resolved}: the file is empty`);
  return {
    text,
    bytes: stat.size,
    hash: contentHash(text),
    ext,
    name: path.basename(resolved),
    path: resolved,
  };
}

export interface ChunkOptions {
  /** Characters per chunk. Below 200 a chunk stops carrying an idea. */
  chunkChars?: number;
  /** Hard cap for one chunk; long blocks are split further to respect it. */
  maxChunkChars?: number;
}

export interface TextChunk {
  index: number;
  text: string;
}

/**
 * Split text into overlapping-free pieces on paragraph boundaries.
 *
 * Paragraphs first, because that is where prose changes subject. A single
 * oversized block (minified JSON, a wall of text with no breaks) is split on
 * line boundaries, and a single oversized *line* is cut at the cap: refusing
 * to import a file because one line is long would be a worse answer than
 * losing the line break.
 */
export function chunkText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const target = Math.max(200, Math.trunc(options.chunkChars ?? 800));
  const hardMax = Math.max(target, Math.trunc(options.maxChunkChars ?? target * 2));
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const blocks = normalized
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks: TextChunk[] = [];
  let buffer = "";
  const flush = (): void => {
    if (!buffer) return;
    chunks.push({ index: chunks.length, text: buffer });
    buffer = "";
  };

  for (const block of blocks) {
    const pieces = block.length > hardMax ? splitLongBlock(block, hardMax) : [block];
    for (const piece of pieces) {
      if (buffer && buffer.length + piece.length + 2 > target) flush();
      buffer = buffer ? `${buffer}\n\n${piece}` : piece;
    }
  }
  flush();
  return chunks;
}

function splitLongBlock(block: string, hardMax: number): string[] {
  const out: string[] = [];
  let buffer = "";
  for (const line of block.split("\n")) {
    if (line.length > hardMax) {
      if (buffer) {
        out.push(buffer);
        buffer = "";
      }
      for (let i = 0; i < line.length; i += hardMax) out.push(line.slice(i, i + hardMax));
      continue;
    }
    if (buffer && buffer.length + line.length + 1 > hardMax) {
      out.push(buffer);
      buffer = "";
    }
    buffer = buffer ? `${buffer}\n${line}` : line;
  }
  if (buffer) out.push(buffer);
  return out;
}

/**
 * The container node's body.
 *
 * Deliberately a rule, not a model call: the overview exists so recall can
 * say what the document is about and where it came from, and paying a model to
 * write it would make importing a folder of notes cost money. A human who
 * wants a better summary can rewrite it with `mem_manage action=revise`.
 */
export function buildDocumentOverview(
  text: string,
  info: { chunks: number; bytes: number; ref: string },
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const head = flat.length > 400 ? `${flat.slice(0, 400)}…` : flat;
  return `${head}\n\n（来源：${info.ref} · ${info.chunks} 段 · ${info.bytes} 字节）`;
}