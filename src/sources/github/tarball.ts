import { mkdir } from "node:fs/promises";
import { type EntryData, extractSync } from "tar";
import type { WarnSink } from "../tree.ts";

// GitHub wraps every archive in one `<owner>-<repo>-<sha>/` folder; `strip` drops it so `destDir`
// holds the repository root itself. `strict` turns anything tar would only warn about into a
// failed extraction, and the sync form leaves no write in flight when that failure throws: the
// next rung empties and reuses `destDir`. The filter warns for each entry it rejects; an entry
// whose type flag tar does not know is dropped before the filter sees it.
export async function extractTarball(
  bytes: Uint8Array,
  destDir: string,
  warn: WarnSink,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  extractSync({
    input: bytes,
    cwd: destDir,
    strip: 1,
    strict: true,
    filter: (_path, entry) => {
      const reason = rejectionReason(entry);
      if (reason !== null) warn(`skipped tarball entry ${entry.path}: ${reason}`);
      return reason === null;
    },
  });
}

// tar would strip an absolute root and extract the rest; the store takes neither that nor a link.
// The root is looked for after the top folder too: `top/c:d` is drive `c:` once `strip` has run.
function rejectionReason(entry: EntryData): string | null {
  if (entry.type !== "File" && entry.type !== "Directory") {
    return `${entry.type} entries are never extracted`;
  }
  if (/^([^\\/]*[\\/])?([\\/]|[A-Za-z]:)/.test(entry.path)) return "absolute paths are rejected";
  if (entry.path.split(/[\\/]+/).includes("..")) return "path traversal is rejected";
  return null;
}
