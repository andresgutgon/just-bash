import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/index.js";
import type {
  BufferEncoding,
  FileContent,
  WriteFileOptions,
} from "../fs/interface.js";

// `deferRedirectTruncation`: what keeps the default behavior, and how a
// deferred truncation interacts with nested commands, errors and descriptors.

class ReadOnlyTargetFs extends InMemoryFs {
  override async writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    if (path === "/d/f") {
      throw Object.assign(new Error("EACCES: permission denied"), {
        code: "EACCES",
      });
    }
    return super.writeFile(path, content, options);
  }
}

class RecordingFs extends InMemoryFs {
  readonly writes: string[] = [];

  override async writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    this.record("write", path, content);
    return super.writeFile(path, content, options);
  }

  override async appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    this.record("append", path, content);
    return super.appendFile(path, content, options);
  }

  private record(kind: string, path: string, content: FileContent): void {
    if (!path.startsWith("/d/")) return;
    const text =
      typeof content === "string" ? content : new TextDecoder().decode(content);
    this.writes.push(`${kind} ${path} ${JSON.stringify(text)}`);
  }
}

async function run(script: string) {
  const fs = new RecordingFs({ "/d/f": "old\n" });
  const bash = new Bash({ fs, deferRedirectTruncation: true });
  const result = await bash.exec(script);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    writes: fs.writes,
    f: (await fs.exists("/d/f")) ? await fs.readFile("/d/f") : null,
  };
}

describe("deferRedirectTruncation: open checks", () => {
  it("still refuses an existing file under noclobber", async () => {
    const r = await run("set -C; echo hi > /d/f");
    expect(r.writes).toEqual([]);
    expect(r.f).toBe("old\n");
    expect(r.stderr).toBe("bash: /d/f: cannot overwrite existing file\n");
    expect(r.exitCode).toBe(1);
  });

  it("defers >| under noclobber", async () => {
    const r = await run("set -C; echo hi >| /d/f");
    expect(r.writes).toEqual(['write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("still refuses a directory target", async () => {
    const r = await run("echo hi > /d");
    expect(r.writes).toEqual([]);
    expect(r.stderr).toBe("bash: /d: Is a directory\n");
    expect(r.exitCode).toBe(1);
  });

  it("empties a pending target when a later redirection fails", async () => {
    const r = await run("echo hi > /d/f < /d/missing");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.stderr).toBe("bash: /d/missing: No such file or directory\n");
    expect(r.exitCode).toBe(1);
  });

  it("empties a pending target when the command exits", async () => {
    const r = await run("exit 3 > /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.exitCode).toBe(3);
  });

  it("empties a pending target when the command word expands to nothing", async () => {
    const r = await run("$EMPTY > /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.exitCode).toBe(0);
  });
});

describe("deferRedirectTruncation: what keeps the default behavior", () => {
  it("does not defer exec > f", async () => {
    const r = await run("exec > /d/f; echo hi");
    expect(r.writes).toEqual(['write /d/f ""', 'append /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("does not defer a numeric descriptor", async () => {
    const r = await run("echo hi 3> /d/f >&3");
    expect(r.writes).toEqual(['write /d/f ""', 'append /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("does not defer a bare redirection", async () => {
    const r = await run("> /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
  });

  it("does not defer a compound command", async () => {
    const r = await run("{ echo hi; } > /d/f");
    expect(r.writes).toEqual(['write /d/f ""', 'write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("does not defer a function definition's redirection", async () => {
    const r = await run("fn() { echo hi; } > /d/f; fn");
    expect(r.writes).toEqual(['write /d/f ""', 'write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });
});

describe("deferRedirectTruncation: nested commands", () => {
  it("truncates before a function body appends to the same file", async () => {
    // bash: "a" (the open truncated f before the body ran).
    const r = await run("fn() { echo a >> /d/f; }; fn > /d/f");
    expect(r.writes).toEqual(['write /d/f ""', 'append /d/f "a\\n"']);
    expect(r.f).toBe("a\n");
  });

  it("truncates before eval writes the same file", async () => {
    const r = await run("eval 'echo a > /d/f' > /d/f");
    expect(r.writes).toEqual(['write /d/f ""', 'write /d/f "a\\n"']);
    expect(r.f).toBe("a\n");
  });

  it("truncates before a nested bash -c reads the same file", async () => {
    const r = await run("bash -c 'cat < /d/f' > /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
  });

  it("truncates before output goes through a descriptor to the same file", async () => {
    // bash: "a" (fd 4 appends after the open truncated f).
    const r = await run("exec 4>> /d/f; fn() { echo a >&4; }; fn > /d/f");
    expect(r.writes).toEqual([
      'append /d/f ""', // exec 4>> keeps the default open
      'write /d/f ""',
      'append /d/f "a\\n"',
    ]);
    expect(r.f).toBe("a\n");
  });

  it("keeps the old content for a command that reads it directly", async () => {
    // Known difference from bash, where `fn` prints nothing.
    const r = await run("fn() { cat /d/f; }; fn > /d/f");
    expect(r.f).toBe("old\n");
  });
});

describe("deferRedirectTruncation: target changes during the command", () => {
  it("does not recreate a target the command removed", async () => {
    const r = await run("rm /d/f > /d/f");
    expect(r.writes).toEqual([]);
    expect(r.f).toBeNull();
    expect(r.exitCode).toBe(0);
  });

  it("reports a write error after the command ran", async () => {
    // Default: the open fails before `touch` runs. Deferred: the error comes
    // from the first write, after the command ran.
    for (const deferRedirectTruncation of [false, true]) {
      const fs = new ReadOnlyTargetFs({ "/d/f": "old\n" });
      const bash = new Bash({ fs, deferRedirectTruncation });
      await expect(bash.exec("touch /d/ran > /d/f")).rejects.toThrow("EACCES");
      expect(await fs.exists("/d/ran")).toBe(deferRedirectTruncation);
      expect(await fs.readFile("/d/f")).toBe("old\n");
    }
  });
});
