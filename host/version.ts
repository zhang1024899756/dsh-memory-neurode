/**
 * Package version, read from the installed package.json.
 *
 * Not a JSON import: `resolveJsonModule` + import attributes would tie the
 * build to a TypeScript/Node flag combination for one string. This works from
 * both `lib/host/*.js` (production) and through a bundler (tests).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | null = null;

export function packageVersion(): string {
  if (cached) return cached;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(path.join(here, "..", "..", "package.json"), "utf8")) as {
      version?: string;
    };
    cached = String(pkg.version ?? "0.0.0");
  } catch {
    cached = "0.0.0";
  }
  return cached;
}