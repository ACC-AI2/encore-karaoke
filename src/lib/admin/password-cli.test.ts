import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialsMatch, loadCredentials, PROD_CREDENTIALS_FILE } from "./credentials";
import { runPasswordCli, type CliIo } from "./password-cli";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "encore-cli-"));
  file = join(dir, "admin-credentials.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function io(opts: { stdin?: string; typed?: string[] } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const typed = [...(opts.typed ?? [])];
  const cli: CliIo = {
    askHidden: opts.typed ? async () => typed.shift() ?? "" : null,
    readStdin: async () => opts.stdin ?? "",
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  return { cli, out, err };
}

describe("pnpm admin:password", () => {
  it("sets a password read from stdin (first line), keeping the default username", async () => {
    const t = io({ stdin: "from the box 1\nignored\n" });
    expect(await runPasswordCli(["--file", file], t.cli, "/repo")).toBe(0);
    const c = await loadCredentials(file);
    expect(c).toMatchObject({ kind: "custom", username: "admin" });
    if (c.kind === "custom")
      expect(await credentialsMatch(c, "admin", "from the box 1")).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(t.out.join("\n")).toContain(file);
    expect(t.out.join("\n")).not.toContain("from the box 1");
  });

  it("asks twice on a terminal, with --user, and refuses when the two differ", async () => {
    const bad = io({ typed: ["typed password", "typed passwors"] });
    expect(await runPasswordCli(["--file", file, "--user", "sam"], bad.cli, "/repo")).toBe(1);
    expect(bad.err.join("\n")).toMatch(/different[\s\S]*Nothing was changed/);
    const good = io({ typed: ["typed password", "typed password"] });
    expect(await runPasswordCli(["--file", file, "--user", "sam"], good.cli, "/repo")).toBe(0);
    expect(await loadCredentials(file)).toMatchObject({ username: "sam" });
  });

  it("keeps the current username when --user isn't given", async () => {
    await runPasswordCli(
      ["--file", file, "--user", "sam"],
      io({ stdin: "first password" }).cli,
      "/",
    );
    await runPasswordCli(["--file", file], io({ stdin: "second password" }).cli, "/");
    expect(await loadCredentials(file)).toMatchObject({ username: "sam" });
  });

  it("applies the same rules as the Account page", async () => {
    for (const pw of ["short", "admin", ""]) {
      const t = io({ stdin: pw });
      expect(await runPasswordCli(["--file", file], t.cli, "/repo")).toBe(1);
    }
    await expect(stat(file)).rejects.toThrow();
  });

  it("--reset deletes the file; again, says there was nothing", async () => {
    await runPasswordCli(["--file", file], io({ stdin: "from the box 1" }).cli, "/repo");
    const t = io();
    expect(await runPasswordCli(["--file", file, "--reset"], t.cli, "/repo")).toBe(0);
    await expect(stat(file)).rejects.toThrow();
    const again = io();
    await runPasswordCli(["--file", file, "--reset"], again.cli, "/repo");
    expect(again.out.join("")).toMatch(/no file/);
  });

  it("needs exactly one target, absolute; --prod and --dev name the right files", async () => {
    for (const args of [[], ["--prod", "--dev"], ["--file", "relative.json"], ["--bogus"]])
      expect(await runPasswordCli(args, io().cli, "/repo"), args.join(" ")).toBe(2);
    expect(PROD_CREDENTIALS_FILE).toMatch(/\.config\/encore\/admin-credentials\.json$/);
    const t = io();
    // --dev resolves inside the repo given; --reset on a missing file touches nothing.
    await runPasswordCli(["--dev", "--reset"], t.cli, dir);
    expect(t.out.join("")).toContain(join(dir, ".data", "admin-credentials.dev.json"));
  });
});
