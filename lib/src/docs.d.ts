/** A document bigger than this is a database to query, not a memory to inject. */
export declare const MAX_DOCUMENT_BYTES: number;
/** Above this the import would spend minutes writing rows nobody asked for. */
export declare const MAX_DOCUMENT_CHUNKS = 2000;
export declare function isTextExtension(ext: string): boolean;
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
export declare function readTextDocument(filePath: string): ReadDocumentResult;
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
export declare function chunkText(text: string, options?: ChunkOptions): TextChunk[];
/**
 * The container node's body.
 *
 * Deliberately a rule, not a model call: the overview exists so recall can
 * say what the document is about and where it came from, and paying a model to
 * write it would make importing a folder of notes cost money. A human who
 * wants a better summary can rewrite it with `mem_manage action=revise`.
 */
export declare function buildDocumentOverview(text: string, info: {
    chunks: number;
    bytes: number;
    ref: string;
}): string;
