import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertValidRepoPath, type FileMode } from "@reposphere/core";
import { CliError } from "./types";

export const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_COMMIT = 5000;

export const ALWAYS_IGNORED_SEGMENTS = new Set([
  ".reposphere",
  ".git",
  "node_modules",
]);

const SAFE_ENV_TEMPLATE_FILES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

export interface WorkingFileInfo {
  relPath: string;
  absPath: string;
  size: number;
  mode: FileMode;
}

export interface IgnoreMatcher {
  isIgnored(relPath: string, isDirectory?: boolean): boolean;
  isDefaultSecret(relPath: string): boolean;
}

export function atomicWriteFile(
  targetPath: string,
  content: string | Buffer,
  fileMode?: number
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);

  try {
    fs.writeFileSync(tmpPath, content, fileMode !== undefined ? { mode: fileMode } : undefined);
    if (fileMode !== undefined) {
      fs.chmodSync(tmpPath, fileMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function safeReadJson<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as T;
}

export async function hashBlobFile(
  absPath: string
): Promise<{ hash: string; size: number }> {
  const stat = fs.lstatSync(absPath);
  if (stat.isSymbolicLink()) {
    throw new CliError("SYMLINK_UNSUPPORTED", `Symlinks are not supported: ${absPath}`);
  }
  if (!stat.isFile()) {
    throw new CliError("NOT_A_FILE", `Not a regular file: ${absPath}`);
  }
  if (stat.size > MAX_FILE_SIZE_BYTES) {
    throw new CliError(
      "FILE_TOO_LARGE",
      `File exceeds maximum size of ${MAX_FILE_SIZE_BYTES} bytes (${stat.size} bytes): ${absPath}`
    );
  }

  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let size = 0;
    const stream = fs.createReadStream(absPath);
    stream.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.byteLength;
      if (size > MAX_FILE_SIZE_BYTES) {
        stream.destroy();
        reject(
          new CliError(
            "FILE_TOO_LARGE",
            `File exceeds maximum size of ${MAX_FILE_SIZE_BYTES} bytes`
          )
        );
        return;
      }
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ hash: hash.digest("hex"), size }));
  });
}

export function detectFileMode(stat: fs.Stats): FileMode {
  if (process.platform === "win32") return "100644";
  return (stat.mode & 0o111) !== 0 ? "100755" : "100644";
}

export function isSecretLikePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized).toLowerCase();

  if (SAFE_ENV_TEMPLATE_FILES.has(base)) {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx")
  ) {
    return true;
  }
  if (
    base === "id_rsa" ||
    base.startsWith("id_rsa.") ||
    base === "id_ed25519" ||
    base.startsWith("id_ed25519.") ||
    base === "id_dsa" ||
    base.startsWith("id_ecdsa")
  ) {
    return true;
  }
  return false;
}

interface ParsedRule {
  dirOnly: boolean;
  anchored: boolean;
  matcher: (relPath: string) => boolean;
}

function globToRegex(pattern: string, anchored: boolean): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*")
    .replace(/\?/g, "[^/]");

  if (anchored) {
    // eslint-disable-next-line security/detect-non-literal-regexp
    return new RegExp(`^${escaped}(?:/.*)?$`);
  }
  // eslint-disable-next-line security/detect-non-literal-regexp
  return new RegExp(`(?:^|/)${escaped}(?:/.*)?$`);
}

export function createIgnoreMatcher(repoRoot: string): IgnoreMatcher {
  const ignorePath = path.join(repoRoot, ".reposphereignore");
  const rules: ParsedRule[] = [];

  if (fs.existsSync(ignorePath)) {
    const raw = fs.readFileSync(ignorePath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;

      const dirOnly = line.endsWith("/");
      const withoutTrailing = dirOnly ? line.slice(0, -1) : line;
      const anchored = withoutTrailing.startsWith("/");
      const cleanPattern = anchored ? withoutTrailing.slice(1) : withoutTrailing;
      if (!cleanPattern) continue;

      const hasSlash = cleanPattern.includes("/");
      const regex = globToRegex(cleanPattern, anchored || hasSlash);
      rules.push({
        dirOnly,
        anchored: anchored || hasSlash,
        matcher: (rel) => regex.test(rel),
      });
    }
  }

  return {
    isDefaultSecret(relPath: string): boolean {
      return isSecretLikePath(relPath);
    },
    isIgnored(relPath: string, isDirectory = false): boolean {
      const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!clean) return false;

      const segments = clean.split("/");
      for (const seg of segments) {
        if (ALWAYS_IGNORED_SEGMENTS.has(seg)) {
          return true;
        }
      }

      if (!isDirectory && isSecretLikePath(clean)) {
        return true;
      }

      for (const rule of rules) {
        if (rule.dirOnly && !isDirectory) {
          // Directory rule also ignores files inside that directory
          if (clean.includes("/") && rule.matcher(clean)) {
            return true;
          }
          continue;
        }
        if (rule.matcher(clean)) {
          return true;
        }
      }

      return false;
    },
  };
}

export interface WalkOptions {
  onSymlink?: (relPath: string) => void;
  onSecretIgnored?: (relPath: string) => void;
}

export function walkWorkingFiles(
  repoRoot: string,
  ignoreMatcher: IgnoreMatcher,
  options: WalkOptions = {},
  subPath = ""
): WorkingFileInfo[] {
  const results: WorkingFileInfo[] = [];
  const startDir = subPath ? path.join(repoRoot, subPath) : repoRoot;
  if (!fs.existsSync(startDir)) return results;

  const entries = fs.readdirSync(startDir, { withFileTypes: true });
  for (const entry of entries) {
    const relPath = subPath ? `${subPath}/${entry.name}` : entry.name;
    const absPath = path.join(repoRoot, relPath);

    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink()) {
      options.onSymlink?.(relPath);
      continue;
    }

    if (lstat.isDirectory()) {
      if (ALWAYS_IGNORED_SEGMENTS.has(entry.name) || ignoreMatcher.isIgnored(relPath, true)) {
        continue;
      }
      results.push(...walkWorkingFiles(repoRoot, ignoreMatcher, options, relPath));
      continue;
    }

    if (!lstat.isFile()) {
      continue;
    }

    if (ignoreMatcher.isDefaultSecret(relPath)) {
      options.onSecretIgnored?.(relPath);
      continue;
    }

    if (ignoreMatcher.isIgnored(relPath, false)) {
      continue;
    }

    assertValidRepoPath(relPath);
    results.push({
      relPath,
      absPath,
      size: lstat.size,
      mode: detectFileMode(lstat),
    });
  }

  return results.sort((a, b) =>
    Buffer.compare(Buffer.from(a.relPath, "utf8"), Buffer.from(b.relPath, "utf8"))
  );
}

export function ensurePathInsideRoot(repoRoot: string, relPath: string): string {
  assertValidRepoPath(relPath);
  const rootResolved = path.resolve(repoRoot);
  const targetResolved = path.resolve(rootResolved, relPath);
  if (
    targetResolved !== rootResolved &&
    !targetResolved.startsWith(rootResolved + path.sep)
  ) {
    throw new CliError(
      "UNSAFE_PATH",
      `Path escapes repository root: ${relPath}`
    );
  }
  return targetResolved;
}

export function pruneEmptyParentDirs(repoRoot: string, relFilePath: string): void {
  const rootResolved = path.resolve(repoRoot);
  let current = path.dirname(path.resolve(rootResolved, relFilePath));

  while (current !== rootResolved && current.startsWith(rootResolved + path.sep)) {
    if (!fs.existsSync(current)) {
      current = path.dirname(current);
      continue;
    }
    const items = fs.readdirSync(current);
    if (items.length > 0) {
      break;
    }
    fs.rmdirSync(current);
    current = path.dirname(current);
  }
}
