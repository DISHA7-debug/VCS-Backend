import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

describe("Task 1.2: CLI extracted to cli/ package", () => {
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

  it("cli/index.js --help lists all legacy commands", () => {
    const res = spawnSync(process.execPath, ["cli/index.js", "--help"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status).toBe(0);
    for (const cmd of ["init", "add", "commit", "push", "pull", "revert"]) {
      expect(res.stdout).toContain(cmd);
    }
  });
});
