import { describe, expect, it } from "vitest";
import { Bash } from "../Bash.js";
import { InMemoryFs } from "../fs/in-memory-fs/index.js";
import type {
  BufferEncoding,
  FileContent,
  WriteFileOptions,
} from "../fs/interface.js";

// `deferRedirectTruncation`: a simple command's `>` on an existing file
// writes the file once, with the output, instead of emptying it first.

const MISSING = "cat: /d/missing: No such file or directory\n";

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

async function run(script: string, deferRedirectTruncation = true) {
  const fs = new RecordingFs({ "/d/f": "old\n", "/d/g": "g\n" });
  const bash = new Bash({ fs, deferRedirectTruncation });
  const result = await bash.exec(script);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    writes: fs.writes,
    f: (await fs.exists("/d/f")) ? await fs.readFile("/d/f") : null,
    read: (path: string) => fs.readFile(path),
  };
}

describe("deferRedirectTruncation off (default)", () => {
  it("empties an existing target at open, then writes the output", async () => {
    const r = await run("echo hi > /d/f", false);
    expect(r.writes).toEqual(['write /d/f ""', 'write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("appends an empty string at open for >>", async () => {
    const r = await run("echo hi >> /d/f", false);
    expect(r.writes).toEqual(['append /d/f ""', 'append /d/f "hi\\n"']);
    expect(r.f).toBe("old\nhi\n");
  });

  it("lets a command read the old content of its target as bash does", async () => {
    const r = await run("cat /d/f > /d/f", false);
    expect(r.f).toBe("");
  });
});

describe("deferRedirectTruncation on", () => {
  it("writes an existing target once with >", async () => {
    const r = await run("echo hi > /d/f");
    expect(r.writes).toEqual(['write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(0);
  });

  it("writes an existing target once with >|", async () => {
    const r = await run("echo hi >| /d/f");
    expect(r.writes).toEqual(['write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("empties the target once when the command has no output", async () => {
    const r = await run("true > /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.exitCode).toBe(0);
  });

  it("empties the target once when the command fails", async () => {
    const r = await run("cat /d/missing > /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.stderr).toBe(MISSING);
    expect(r.exitCode).toBe(1);
  });

  it("creates a new file at open, as before", async () => {
    const r = await run("echo hi > /d/new");
    expect(r.writes).toEqual(['write /d/new ""', 'write /d/new "hi\\n"']);
    expect(await r.read("/d/new")).toBe("hi\n");
  });

  it("skips the empty append of >> on an existing file", async () => {
    const r = await run("echo hi >> /d/f");
    expect(r.writes).toEqual(['append /d/f "hi\\n"']);
    expect(r.f).toBe("old\nhi\n");
  });

  it("creates a new file at open for >>, as before", async () => {
    const r = await run("echo hi >> /d/new");
    expect(r.writes).toEqual(['append /d/new ""', 'append /d/new "hi\\n"']);
    expect(await r.read("/d/new")).toBe("hi\n");
  });

  it("does not touch an existing file for >> with no output", async () => {
    const r = await run("true >> /d/f");
    expect(r.writes).toEqual([]);
    expect(r.f).toBe("old\n");
  });

  it("replaces the content when a later >> routes the same path", async () => {
    const r = await run("echo hi > /d/f >> /d/f");
    expect(r.writes).toEqual(['write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("writes stderr once with 2>", async () => {
    const r = await run("cat /d/missing 2> /d/f");
    expect(r.writes).toEqual([`write /d/f ${JSON.stringify(MISSING)}`]);
    expect(r.f).toBe(MISSING);
    expect(r.stderr).toBe("");
    expect(r.exitCode).toBe(1);
  });

  it("writes both streams once with &>", async () => {
    const r = await run("cat /d/g /d/missing &> /d/f");
    expect(r.writes).toEqual([`write /d/f ${JSON.stringify(`g\n${MISSING}`)}`]);
    expect(r.f).toBe(`g\n${MISSING}`);
    expect(r.exitCode).toBe(1);
  });

  it("writes both streams once with >& file", async () => {
    const r = await run("cat /d/g /d/missing >& /d/f");
    expect(r.writes).toEqual([`write /d/f ${JSON.stringify(`g\n${MISSING}`)}`]);
    expect(r.f).toBe(`g\n${MISSING}`);
  });

  it("writes both streams once with > f 2>&1", async () => {
    const r = await run("cat /d/g /d/missing > /d/f 2>&1");
    expect(r.writes).toEqual([`write /d/f ${JSON.stringify(`g\n${MISSING}`)}`]);
    expect(r.f).toBe(`g\n${MISSING}`);
  });

  it("writes the last stage of a pipeline once", async () => {
    const r = await run("echo hi | cat > /d/f");
    expect(r.writes).toEqual(['write /d/f "hi\\n"']);
    expect(r.f).toBe("hi\n");
  });

  it("truncates before a later < reads the same path", async () => {
    const r = await run("cat > /d/f < /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
    expect(r.stdout).toBe("");
  });

  it("truncates before a later <> reads the same path", async () => {
    const r = await run("cat > /d/f 0<> /d/f");
    expect(r.writes).toEqual(['write /d/f ""']);
    expect(r.f).toBe("");
  });

  it("lets the command read the old content of its own target", async () => {
    // Known difference from bash, which prints nothing and leaves f empty.
    const r = await run("cat /d/f > /d/f");
    expect(r.writes).toEqual(['write /d/f "old\\n"']);
    expect(r.f).toBe("old\n");
  });
});
