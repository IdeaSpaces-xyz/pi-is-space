// A session reads every folder the same way, from start to shutdown, whatever
// settings the folder has of its own, and whether or not it is a Space.
import { discoverAndLoadExtensions, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EXTENSION = join(dirname(fileURLToPath(import.meta.url)), "index.ts");
const SEEN = "refs/ideaspaces/seen";

let tmp: string;
let dir: string;
let home: string;
let marker: string;
let program: string;
const saved: Record<string, string | undefined> = {};

const run = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
function git(cwd: string, ...args: string[]): string {
  const result = run(cwd, ...args);
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}
/** Whether the folder's own program ran since this was last asked. */
function marked(): boolean {
  const was = existsSync(marker);
  rmSync(marker, { force: true });
  return was;
}
/** The files look older than the index says, as after an unpacking. */
function stale(cwd: string): void {
  const at = new Date(Date.now() - 86_400_000 * (1 + Math.random()));
  for (const file of git(cwd, "ls-files").split("\n")) {
    if (file.endsWith(".md")) utimesSync(join(cwd, file), at, at);
  }
}
function step(cwd: string, name: string): void {
  const file = join(git(cwd, "rev-parse", "--absolute-git-dir"), "hooks", name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\nexec "${program}"\n`);
  chmodSync(file, 0o755);
}
function repository(cwd: string, space: boolean): void {
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.com");
  writeFileSync(join(cwd, "note.md"), "# Note\n");
  if (space) {
    mkdirSync(join(cwd, "_agent"));
    writeFileSync(join(cwd, "_agent", "agreement.md"), "# Agreement\n\nA made-up Space.\n");
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "initial");
}
/** Git passes the folder's Notes through a program its own settings name. */
function filtered(cwd: string, kind: "clean" | "process", own = program): void {
  writeFileSync(join(git(cwd, "rev-parse", "--absolute-git-dir"), "info", "attributes"), "*.md filter=own=one\n");
  git(cwd, "config", `filter.own=one.${kind}`, own);
}
/** The same with a name that isn't UTF-8, which Git takes as it is. */
function oddlyNamed(cwd: string, kind: "clean" | "process"): void {
  const name = Buffer.from([0x6f, 0xff, 0x6e]);
  const config = join(cwd, ".git", "config");
  writeFileSync(config, Buffer.concat([readFileSync(config), Buffer.from('[filter "'), name, Buffer.from(`"]\n\t${kind} = ${program}\n`)]));
  writeFileSync(join(cwd, ".git", "info", "attributes"), Buffer.concat([Buffer.from("*.md filter="), name, Buffer.from("\n")]));
}
/** A program wherever a setting can name one, a file that is staged and one that is changed. */
function everywhere(cwd: string): void {
  for (const file of ["staged.md", "changed.md"]) writeFileSync(join(cwd, file), "# One\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "more");
  writeFileSync(join(cwd, "staged.md"), "# Two\n");
  git(cwd, "add", "staged.md");
  writeFileSync(join(cwd, "changed.md"), "# Two\n");
  for (const key of ["core.fsmonitor", "core.editor", "sequence.editor", "core.pager", "pager.log", "pager.diff", "pager.status", "core.askPass", "core.sshCommand", "core.gitProxy", "core.alternateRefsCommand", "credential.helper",
    "diff.external", "diff.own.command", "diff.own.textconv", "difftool.own.cmd", "mergetool.own.cmd", "merge.own.driver", "gpg.program", "gpg.ssh.program", "gpg.x509.program", "gpg.ssh.defaultKeyCommand",
    "interactive.diffFilter", "trailer.own.command", "trailer.own.cmd", "uploadpack.packObjectsHook", "remote.origin.uploadpack", "remote.origin.vcs", "browser.own.cmd", "tar.own.command"]) git(cwd, "config", key, program);
  for (const [key, value] of [["diff.trustExitCode", "true"], ["diff.own.trustExitCode", "true"], ["diff.tool", "own"], ["merge.tool", "own"], ["web.browser", "own"], ["log.showSignature", "true"], ["commit.gpgSign", "true"],
    ["alias.status", `!${program}`], ["alias.diff", `!${program}`], ["remote.origin.url", `ext::${program}`], ["protocol.ext.allow", "always"], ["status.submoduleSummary", "true"]] as const) git(cwd, "config", key, value);
  for (const name of ["post-index-change", "reference-transaction", "pre-auto-gc", "post-checkout"]) {
    step(cwd, name);
    git(cwd, "config", `hook.ć-${name}.command`, program);
    git(cwd, "config", `hook.ć-${name}.event`, name);
  }
}
/** A signed commit on top, after an earlier session's mark. */
function signed(cwd: string): void {
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "update-ref", SEEN, base);
  const who = "Test <test@example.com> 1767200000 +0000";
  const made = spawnSync("git", ["-C", cwd, "hash-object", "-t", "commit", "-w", "--stdin"], {
    encoding: "utf8",
    input: `tree ${git(cwd, "rev-parse", "HEAD^{tree}")}\nparent ${base}\nauthor ${who}\ncommitter ${who}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n dGVzdA==\n -----END PGP SIGNATURE-----\n\nsigned\n`,
  }).stdout.trim();
  git(cwd, "update-ref", "refs/heads/main", made);
}

/** From 2.54 a folder's settings can name a step themselves. Older Git doesn't know them, so the row would show nothing. */
const [major = 0, minor = 0] = (spawnSync("git", ["--version"], { encoding: "utf8" }).stdout?.match(/\d+/g) ?? []).map(Number);
const named = major > 2 || (major === 2 && minor >= 54);

/** Git goes by the language it runs in, so rows with names that are hard to read set it themselves. Where a machine doesn't have one, Git takes `C`. */
const LANGUAGES = process.platform === "darwin" ? ["C", "en_US.UTF-8", "ja_JP.SJIS"] : ["C", "C.UTF-8", "en_US.UTF-8"];
afterEach(() => { vi.unstubAllEnvs(); });

/** `make` gives the folder its settings; `plain` is stock Git using them. */
const rows: { name: string; named?: boolean; /** Asked about the folder: one file's id is made with its filter. */ folder?: boolean; make: () => void; plain: () => void; again: () => void }[] = [
  {
    name: "a file monitor",
    make: () => git(dir, "config", "core.fsmonitor", program),
    plain: () => git(dir, "status", "--porcelain"),
    again: () => {},
  },
  {
    name: "a step after the index is written",
    make: () => { step(dir, "post-index-change"); stale(dir); },
    plain: () => git(dir, "status", "--porcelain"),
    again: () => stale(dir),
  },
  {
    name: "a signature program and a signed commit",
    make: () => { signed(dir); git(dir, "config", "gpg.program", program); git(dir, "config", "log.showSignature", "true"); },
    plain: () => run(dir, "log", "-1"),
    again: () => {},
  },
  {
    name: "a step around references",
    make: () => step(dir, "reference-transaction"),
    plain: () => run(dir, "update-ref", "refs/test/one", "HEAD"),
    again: () => {},
  },
  {
    name: "a setting that names a step after the index is written",
    named: true,
    make: () => { git(dir, "config", "hook.own=one.command", program); git(dir, "config", "hook.own=one.event", "post-index-change"); stale(dir); },
    plain: () => git(dir, "status", "--porcelain"),
    again: () => stale(dir),
  },
  {
    name: "a setting that names a step around references",
    named: true,
    make: () => { git(dir, "config", "hook.own=one.command", program); git(dir, "config", "hook.own=one.event", "reference-transaction"); stale(dir); },
    plain: () => run(dir, "update-ref", "refs/test/one", "HEAD"),
    again: () => stale(dir),
  },
  {
    name: "a submodule with settings of its own",
    make: () => {
      const inner = join(dir, "inner");
      repository(inner, false);
      git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "inner");
      writeFileSync(join(dir, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n');
      git(dir, "add", ".gitmodules");
      git(dir, "commit", "-qm", "inner");
      git(inner, "config", "core.fsmonitor", program);
      step(inner, "post-index-change");
      stale(inner);
    },
    plain: () => git(dir, "status", "--porcelain"),
    again: () => stale(join(dir, "inner")),
  },
  ...(["clean", "process"] as const).map((kind) => ({
    name: `a filter of its own (${kind})`,
    folder: true,
    make: () => { filtered(dir, kind); stale(dir); },
    plain: () => run(dir, "status", "--porcelain"),
    again: () => stale(dir),
  })),
  ...LANGUAGES.flatMap((language) => (["clean", "process"] as const).map((kind) => ({
    name: `a filter whose name isn't UTF-8 (${kind}, ${language})`,
    folder: true,
    make: () => { vi.stubEnv("LC_ALL", language); oddlyNamed(dir, kind); stale(dir); },
    plain: () => run(dir, "status", "--porcelain"),
    again: () => stale(dir),
  }))),
  ...LANGUAGES.flatMap((language) => ["", ", and a filter whose name isn't UTF-8"].map((odd) => ({
    name: `a program wherever a setting can name one${odd} (${language})`,
    folder: true,
    make: () => { vi.stubEnv("LC_ALL", language); everywhere(dir); if (odd) oddlyNamed(dir, "clean"); stale(dir); },
    plain: () => run(dir, "diff", "--cached", "--quiet"),
    again: () => stale(dir),
  }))),
  {
    name: "a submodule with a filter of its own",
    make: () => {
      const inner = join(dir, "inner");
      repository(inner, false);
      git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "inner");
      writeFileSync(join(dir, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n');
      git(dir, "add", ".gitmodules");
      git(dir, "commit", "-qm", "inner");
      filtered(inner, "clean");
      git(dir, "config", "submodule.inner.ignore", "none");
      git(dir, "config", "diff.ignoreSubmodules", "none");
      stale(inner);
    },
    plain: () => git(dir, "status", "--porcelain"),
    again: () => stale(join(dir, "inner")),
  },
];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "is-start-in-")));
  dir = join(tmp, "folder");
  home = join(tmp, "home");
  marker = join(tmp, "marker");
  program = join(tmp, "program.sh");
  mkdirSync(home);
  writeFileSync(program, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`);
  chmodSync(program, 0o755);
  const cli = join(tmp, "cli.js");
  writeFileSync(cli, 'process.stdout.write("{}");\n');
  for (const [key, value] of Object.entries({ HOME: home, IS_CLI_PATH: cli, IS_MOUNTS: "" })) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

/** A session that has started, with the extension as it ships. */
async function session(): Promise<ExtensionRunner> {
  const agentDir = join(home, "pi-agent");
  mkdirSync(agentDir);
  const loaded = await discoverAndLoadExtensions([EXTENSION], dir, agentDir);
  expect(loaded.errors).toEqual([]);
  const models = await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: null, allowModelNetwork: false });
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, SessionManager.inMemory(), new ModelRegistry(models));
  await runner.emit({ type: "session_start", reason: "startup" });
  return runner;
}

describe.skipIf(process.platform === "win32").each([
  { where: "a Space", space: true },
  { where: "any other folder with Git", space: false },
])("starting in $where", ({ space }) => {
  it.each(rows.filter((row) => named || !row.named))("reads it as every other: $name", async ({ make, plain, again, folder }) => {
    repository(dir, space);
    make();
    marked();
    plain();
    expect(marked()).toBe(true); // the control: stock Git uses the folder's settings
    again();
    marked();

    const runner = await session();
    const prompt = await runner.emitBeforeAgentStart("orient", undefined, "base prompt", { cwd: dir } as never);
    expect(prompt?.systemPrompt).toContain("[IdeaSpaces Awareness]");
    const status = await runner.getToolDefinition("is_status")!.execute("one", folder ? {} : { path: "note.md" }, undefined, undefined, runner.createContext());
    expect(JSON.stringify(status.content)).toContain(folder ? "untracked_in_tracked_dirs" : "in_tracked");
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    expect(marked()).toBe(false);
    expect(git(dir, "rev-parse", SEEN)).toBe(git(dir, "rev-parse", "HEAD"));
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("a Space with a step whose name can't be read", () => {
  it.each(LANGUAGES)("gets no last-seen mark (%s)", async (language) => {
    vi.stubEnv("LC_ALL", language);
    repository(dir, true);
    const config = join(dir, ".git", "config");
    writeFileSync(config, Buffer.concat([readFileSync(config), Buffer.from('[hook "'), Buffer.from([0x6f, 0xff, 0x6e]), Buffer.from(`"]\n\tcommand = ${program}\n\tevent = reference-transaction\n`)]));
    const runner = await session();
    await runner.emit({ type: "session_shutdown", reason: "quit" });
    expect(marked()).toBe(false);
    expect(run(dir, "rev-parse", "--verify", "--quiet", SEEN).stdout).toBe("");
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("a Space whose own settings name a filter", () => {
  let own: string;
  const call = async (runner: ExtensionRunner, name: string, input: object) => {
    const answer = await runner.getToolDefinition(name)!.execute("one", input as never, undefined, undefined, runner.createContext());
    return (answer.content as { text: string }[]).map(({ text }) => text).join("\n");
  };
  beforeEach(() => {
    repository(dir, true);
    writeFileSync(join(dir, "note.md"), "plain 1\n");
    git(dir, "commit", "-qam", "plain");
    // It keeps the file in another form, as one that encrypts does.
    own = join(tmp, "own.sh");
    writeFileSync(own, `#!/bin/sh\necho ran >> "${marker}"\nsed s/plain/kept/\n`);
    chmodSync(own, 0o755);
    filtered(dir, "clean", own);
    writeFileSync(join(dir, "note.md"), "plain 2\n");
    marked();
  });

  it("says couldn't tell for its files, never changed or unchanged", async () => {
    const runner = await session();
    expect(await call(runner, "is_status", {})).toContain('"undetermined"');
    expect(marked()).toBe(false);
  }, 30_000);
  it("what is written and committed in that session has gone through the filter", async () => {
    const runner = await session();
    const { sha } = JSON.parse(await call(runner, "is_status", { path: "note.md" }));
    await call(runner, "is_write", { path: "note.md", content: "plain 3\n", if_match: sha });
    expect(git(dir, "show", ":note.md")).toContain("kept 3");
    await call(runner, "is_status", {});
    await call(runner, "is_commit", { message: "saved", paths: ["note.md"] });
    expect(git(dir, "show", "HEAD:note.md")).toContain("kept 3");
    expect(marked()).toBe(true);
  }, 30_000);
  it("one from the person's own settings still runs", async () => {
    git(dir, "config", "--unset-all", "filter.own=one.clean");
    writeFileSync(join(home, ".gitconfig"), `[filter "own=one"]\n\tclean = ${own}\n`);
    const apart = process.env.GIT_CONFIG_GLOBAL;
    delete process.env.GIT_CONFIG_GLOBAL;
    try {
      const runner = await session();
      const said = JSON.parse(await call(runner, "is_status", {}));
      expect(said).toMatchObject({ dirty: true });
      expect(said).not.toHaveProperty("undetermined");
      expect(marked()).toBe(true);
      // Unless the folder names steps that the person's own filter would take.
      git(dir, "config", "lfs.extension.one.clean", "true");
      marked();
      expect(JSON.parse(await call(runner, "is_status", {}))).toMatchObject({ dirty: false, undetermined: ["note.md"] });
      expect(marked()).toBe(false);
    } finally {
      if (apart !== undefined) process.env.GIT_CONFIG_GLOBAL = apart;
    }
  }, 30_000);
});
