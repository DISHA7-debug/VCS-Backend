export const MAX_REPO_PATH_BYTES = 1024;
export const RESERVED_SEGMENT_NAMES = new Set([".reposphere"]);

export class CoreValidationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CoreValidationError";
    this.code = code;
  }
}

export type PathValidationResult =
  | { ok: true; path: string }
  | { ok: false; reason: string };

export interface TreePathCollision {
  normalizedKey: string;
  paths: string[];
}

/**
 * Validates repository-relative file paths per docs/03-system-design.md §5:
 * forward slashes, relative, no leading /, no .., no empty or . segments,
 * no NUL/control characters, <= 1024 UTF-8 bytes, reserved `.reposphere` rejected.
 */
export function validateRepoPath(rawPath: string): PathValidationResult {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return { ok: false, reason: "Path must be a non-empty string" };
  }

  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, reason: "Path must not contain NUL or control characters" };
  }

  if (Buffer.byteLength(rawPath, "utf8") > MAX_REPO_PATH_BYTES) {
    return {
      ok: false,
      reason: `Path exceeds maximum length of ${MAX_REPO_PATH_BYTES} bytes`,
    };
  }

  if (rawPath.includes("\\")) {
    return { ok: false, reason: "Path must use forward slashes only" };
  }

  if (rawPath.startsWith("/")) {
    return { ok: false, reason: "Path must be relative (no leading '/')" };
  }

  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, reason: "Path must not contain empty segments or trailing '/'" };
    }
    if (segment === "." || segment === "..") {
      return { ok: false, reason: "Path must not contain '.' or '..' segments" };
    }
    if (RESERVED_SEGMENT_NAMES.has(segment.toLowerCase())) {
      return { ok: false, reason: `Path segment '${segment}' is reserved` };
    }
  }

  return { ok: true, path: rawPath };
}

export function assertValidRepoPath(rawPath: string): string {
  const result = validateRepoPath(rawPath);
  if (!result.ok) {
    throw new CoreValidationError("INVALID_PATH", result.reason);
  }
  return result.path;
}

/**
 * Detects paths that collide on case-insensitive or Unicode-normalizing filesystems
 * (e.g. macOS APFS/HFS+ folding NFC/NFD or upper/lowercase into the same file).
 * Returned as warnings for CLI checkout; not rejected by the server.
 */
export function detectTreeCollisions(paths: readonly string[]): TreePathCollision[] {
  const groups = new Map<string, Set<string>>();

  for (const p of paths) {
    const key = p.normalize("NFC").toLowerCase();
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      groups.set(key, bucket);
    }
    bucket.add(p);
  }

  const collisions: TreePathCollision[] = [];
  for (const [normalizedKey, bucket] of groups.entries()) {
    if (bucket.size > 1) {
      const sorted = [...bucket].sort((a, b) =>
        Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
      );
      collisions.push({ normalizedKey, paths: sorted });
    }
  }

  return collisions.sort((a, b) =>
    Buffer.compare(
      Buffer.from(a.normalizedKey, "utf8"),
      Buffer.from(b.normalizedKey, "utf8")
    )
  );
}
