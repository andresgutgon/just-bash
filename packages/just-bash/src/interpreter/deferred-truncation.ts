/**
 * Deferred truncation for output redirections (`deferRedirectTruncation`).
 *
 * By default `cmd > file` empties `file` when the redirection opens and
 * writes the output when the command finishes, so the filesystem sees two
 * writes. With deferral, a simple command's `>` on an existing file only
 * records the path as pending. The first output write to that path replaces
 * the content, and a path that receives no output is emptied when the
 * command finishes. Either way the filesystem sees one write.
 *
 * Each simple command owns one scope: the set of resolved paths it has yet to
 * truncate. The registry tracks every scope that is still running, so that a
 * nested command (a function body, `eval`, `source`, `bash -c`) that opens a
 * pending path performs the truncation first and sees the file as bash would.
 */
import type { IFileSystem } from "../fs/interface.js";

export type DeferredTruncationScope = Set<string>;

export class DeferredTruncations {
  private readonly scopes = new Set<DeferredTruncationScope>();

  openScope(): DeferredTruncationScope {
    const scope: DeferredTruncationScope = new Set();
    this.scopes.add(scope);
    return scope;
  }

  closeScope(scope: DeferredTruncationScope): void {
    this.scopes.delete(scope);
  }

  /**
   * Perform now any truncation of `path` that is still pending, except the
   * one held by `except` (the scope that is opening `path` for output and
   * keeps its own pending truncation).
   */
  async settle(
    fs: IFileSystem,
    path: string,
    except?: DeferredTruncationScope,
  ): Promise<void> {
    let pending = false;
    for (const scope of this.scopes) {
      if (scope !== except && scope.delete(path)) pending = true;
    }
    if (pending) await truncate(fs, path);
  }
}

/** Empty every path of `scope` that received no output. */
export async function truncateRemaining(
  fs: IFileSystem,
  scope: DeferredTruncationScope,
): Promise<void> {
  for (const path of [...scope]) {
    scope.delete(path);
    await truncate(fs, path);
  }
}

// A file the command removed stays removed (`rm f > f`), as in bash, where
// the truncation happened before the removal.
async function truncate(fs: IFileSystem, path: string): Promise<void> {
  if (await fs.exists(path)) await fs.writeFile(path, "", "binary");
}
