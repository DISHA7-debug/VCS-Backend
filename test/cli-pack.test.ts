import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 2D (d): Standalone CLI npm packaging", () => {
  it(
    "builds, packs, installs into a clean directory without workspace symlinks, and executes end-to-end",
    () => {
      const repoRoot = path.resolve(__dirname, "..");
      const packDir = makeTempDir("reposphere-pack-");
      const consumerDir = makeTempDir("reposphere-consumer-");
      const workRepoDir = makeTempDir("reposphere-work-");

      execFileSync("npm", ["-w", "@disha7-debug/reposphere", "run", "build"], {
        cwd: repoRoot,
        stdio: "pipe",
      });

      const packStdout = execFileSync(
        "npm",
        ["-w", "@disha7-debug/reposphere", "pack", "--pack-destination", packDir],
        {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      const tarballName = packStdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.endsWith(".tgz"))
        .pop();
      expect(tarballName).toBeTruthy();

      const tarballPath = path.join(packDir, tarballName!);
      expect(fs.existsSync(tarballPath)).toBe(true);

      const tarEntries = execFileSync("tar", ["-tzf", tarballPath], {
        encoding: "utf8",
      })
        .trim()
        .split(/\r?\n/);
      expect(tarEntries).toEqual(
        expect.arrayContaining([
          "package/package.json",
          "package/dist/cli.js",
          "package/README.md",
        ])
      );

      execFileSync("npm", ["init", "-y"], {
        cwd: consumerDir,
        stdio: "pipe",
      });
      execFileSync(
        "npm",
        ["install", "--no-audit", "--no-fund", tarballPath],
        {
          cwd: consumerDir,
          stdio: "pipe",
        }
      );

      const installedBin = path.join(
        consumerDir,
        "node_modules",
        ".bin",
        "reposphere"
      );
      expect(fs.existsSync(installedBin)).toBe(true);

      // Verify zero unbundled runtime dependency requirement (installed node_modules only has scoped package)
      const pkgJson = JSON.parse(
        fs.readFileSync(
          path.join(
            consumerDir,
            "node_modules",
            "@disha7-debug",
            "reposphere",
            "package.json"
          ),
          "utf8"
        )
      ) as { dependencies?: Record<string, string>; bin?: Record<string, string> };
      expect(pkgJson.dependencies).toEqual({});
      expect(pkgJson.bin).toEqual({ reposphere: "dist/cli.js" });

      const helpOut = execFileSync(installedBin, ["--help"], {
        cwd: consumerDir,
        encoding: "utf8",
      });
      expect(helpOut).toContain("RepoSphere CLI v1.0.0");
      expect(helpOut).toContain("reposphere <command>");

      const verOut = execFileSync(installedBin, ["--version"], {
        cwd: consumerDir,
        encoding: "utf8",
      }).trim();
      expect(verOut).toBe("1.0.0");

      // Execute local repository workflow from the clean standalone binary (uses bundled @reposphere/core)
      execFileSync(installedBin, ["init"], {
        cwd: workRepoDir,
        encoding: "utf8",
      });
      fs.writeFileSync(path.join(workRepoDir, "README.md"), "packed binary ok\n");
      execFileSync(installedBin, ["add", "README.md"], {
        cwd: workRepoDir,
        encoding: "utf8",
      });
      const commitOut = execFileSync(
        installedBin,
        [
          "commit",
          "-m",
          "chore: packed cli test",
          "--author-name",
          "Pack Tester",
          "--author-email",
          "pack@example.com",
        ],
        {
          cwd: workRepoDir,
          encoding: "utf8",
        }
      );
      expect(commitOut).toContain("[main");

      const statusOut = execFileSync(installedBin, ["status"], {
        cwd: workRepoDir,
        encoding: "utf8",
      });
      expect(statusOut).toContain("nothing to commit, working tree clean");

      const logOut = execFileSync(installedBin, ["log"], {
        cwd: workRepoDir,
        encoding: "utf8",
      });
      expect(logOut).toContain("chore: packed cli test");
    },
    30_000
  );
});
