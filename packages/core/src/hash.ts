import crypto from "node:crypto";
import { CoreValidationError, assertValidRepoPath } from "./path";

export const MAX_FILES_PER_COMMIT = 5000;
export const MAX_AUTHOR_NAME_LENGTH = 200;
export const MAX_AUTHOR_EMAIL_LENGTH = 320;
export const MAX_COMMIT_MESSAGE_BYTES = 65536;
export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const ALLOWED_FILE_MODES = ["100644", "100755"] as const;
export type FileMode = (typeof ALLOWED_FILE_MODES)[number];

export interface TreeEntry {
  path: string;
  blob: string;
  size: number;
  mode: FileMode;
}

export interface CommitHashInput {
  treeHash: string;
  parents: readonly string[];
  authorName: string;
  authorEmail: string;
  timestampSeconds: number;
  message: string;
}

export function isSha256Hex(value: string): boolean {
  return typeof value === "string" && SHA256_HEX_REGEX.test(value);
}

export function assertSha256Hex(value: string, label = "hash"): string {
  if (!isSha256Hex(value)) {
    throw new CoreValidationError(
      "INVALID_HASH",
      `${label} must be a 64-character lowercase SHA-256 hex string`
    );
  }
  return value;
}

export function hashBlob(content: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

/**
 * Sorts entries strictly by raw UTF-8 byte order (never locale or UTF-16 order)
 * so CLI and server always produce identical tree hashes across OS locales.
 */
export function sortTreeEntries<T extends { path: string }>(
  entries: readonly T[]
): T[] {
  return [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8"))
  );
}

export function validateTreeEntries(entries: readonly TreeEntry[]): TreeEntry[] {
  if (!Array.isArray(entries)) {
    throw new CoreValidationError("INVALID_TREE", "Tree entries must be an array");
  }

  if (entries.length > MAX_FILES_PER_COMMIT) {
    throw new CoreValidationError(
      "TREE_TOO_LARGE",
      `Commit tree exceeds limit of ${MAX_FILES_PER_COMMIT} entries`
    );
  }

  const seenPaths = new Set<string>();
  const validated: TreeEntry[] = [];

  for (const entry of entries) {
    const cleanPath = assertValidRepoPath(entry.path);
    if (seenPaths.has(cleanPath)) {
      throw new CoreValidationError(
        "DUPLICATE_PATH",
        `Duplicate path in tree: '${cleanPath}'`
      );
    }
    seenPaths.add(cleanPath);

    assertSha256Hex(entry.blob, `blob hash for '${cleanPath}'`);

    if (!ALLOWED_FILE_MODES.includes(entry.mode)) {
      throw new CoreValidationError(
        "INVALID_MODE",
        `Unsupported file mode '${String(entry.mode)}' for '${cleanPath}'; only 100644 and 100755 are allowed`
      );
    }

    if (
      typeof entry.size !== "number" ||
      !Number.isInteger(entry.size) ||
      entry.size < 0
    ) {
      throw new CoreValidationError(
        "INVALID_SIZE",
        `Invalid size for '${cleanPath}'`
      );
    }

    validated.push({
      path: cleanPath,
      blob: entry.blob,
      size: entry.size,
      mode: entry.mode,
    });
  }

  return sortTreeEntries(validated);
}

export function formatTreePayload(entries: readonly TreeEntry[]): string {
  const sorted = validateTreeEntries(entries);
  return sorted.map((e) => `${e.mode} ${e.path} ${e.blob}`).join("\n");
}

export function hashTree(entries: readonly TreeEntry[]): string {
  return hashBlob(formatTreePayload(entries));
}

function assertCleanAuthorField(
  value: string,
  maxLength: number,
  label: string
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new CoreValidationError(
      "INVALID_AUTHOR",
      `${label} must be a non-empty string`
    );
  }
  if (value.length > maxLength) {
    throw new CoreValidationError(
      "INVALID_AUTHOR",
      `${label} exceeds maximum length of ${maxLength} characters`
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f<>]/.test(value)) {
    throw new CoreValidationError(
      "INVALID_AUTHOR",
      `${label} must not contain control characters (including NUL, CR, LF) or '<' / '>'`
    );
  }
  return value;
}

export function formatCommitPayload(input: CommitHashInput): string {
  assertSha256Hex(input.treeHash, "treeHash");

  if (!Array.isArray(input.parents)) {
    throw new CoreValidationError("INVALID_PARENTS", "parents must be an array");
  }
  const parentLines = input.parents
    .map((p) => `parent ${assertSha256Hex(p, "parent hash")}\n`)
    .join("");

  if (
    !Number.isInteger(input.timestampSeconds) ||
    input.timestampSeconds < 0
  ) {
    throw new CoreValidationError(
      "INVALID_TIMESTAMP",
      "timestampSeconds must be a non-negative integer"
    );
  }

  const authorName = assertCleanAuthorField(
    input.authorName,
    MAX_AUTHOR_NAME_LENGTH,
    "authorName"
  );
  const authorEmail = assertCleanAuthorField(
    input.authorEmail,
    MAX_AUTHOR_EMAIL_LENGTH,
    "authorEmail"
  );

  if (typeof input.message !== "string") {
    throw new CoreValidationError("INVALID_MESSAGE", "Commit message must be a string");
  }
  if (Buffer.byteLength(input.message, "utf8") > MAX_COMMIT_MESSAGE_BYTES) {
    throw new CoreValidationError(
      "MESSAGE_TOO_LARGE",
      `Commit message exceeds maximum length of ${MAX_COMMIT_MESSAGE_BYTES} bytes`
    );
  }

  return (
    `tree ${input.treeHash}\n` +
    parentLines +
    `author ${authorName} <${authorEmail}> ${input.timestampSeconds}\n\n` +
    input.message
  );
}

export function hashCommit(input: CommitHashInput): string {
  return hashBlob(formatCommitPayload(input));
}
