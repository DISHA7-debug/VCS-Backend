import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

describe("Phase 2C: Standalone bundled TypeScript CLI package", () => {
  it("API entrypoint no longer imports yargs", () => {
    const serverSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/server.ts"),
      "utf8"
    );
    const appSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/app.ts"),
      "utf8"
    );
    expect(serverSrc).not.toContain("yargs");
    expect(appSrc).not.toContain("yargs");
  });

  it("cli/dist/cli.js --help runs standalone with @reposphere/core bundled and lists all commands", () => {
    const cliBin = path.resolve(process.cwd(), "cli/dist/cli.js");
    expect(fs.existsSync(cliBin)).toBe(true);

    const bundledCode = fs.readFileSync(cliBin, "utf8");
    // @reposphere/core must be bundled directly (not dynamically required at runtime)
    expect(bundledCode).not.toContain('require("@reposphere/core")');

    const res = spawnSync(process.execPath, [cliBin, "--help"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status).toBe(0);
    for (const cmd of [
      "login",
      "init",
      "add",
      "status",
      "commit",
      "log",
      "branch",
      "checkout",
      "diff",
      "push",
      "pull",
      "clone",
    ]) {
      expect(res.stdout).toContain(cmd);
    }
  });
});
