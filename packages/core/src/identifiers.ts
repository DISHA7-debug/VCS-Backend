import { CoreValidationError } from "./path";

export const USERNAME_REGEX = /^[a-z0-9-]{3,39}$/;

/**
 * Case-insensitive reserved usernames covering frontend top-level routes,
 * API namespaces, static asset paths, and system/well-known pages.
 */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  // Frontend auth & account routes
  "login",
  "register",
  "signup",
  "auth",
  "logout",
  "logout-all",
  "verify-email",
  "forgot-password",
  "reset-password",
  "oauth",
  "callback",
  "settings",
  "account",
  "accounts",
  "profile",
  "me",
  "users",
  "user",
  "u",
  // App / repo / navigation namespaces
  "new",
  "create",
  "explore",
  "search",
  "notifications",
  "dashboard",
  "issues",
  "issue",
  "pulls",
  "pull",
  "repo",
  "repos",
  "compare",
  "tree",
  "blob",
  "commits",
  "branches",
  // Infrastructure, docs, and system pages
  "api",
  "docs",
  "doc",
  "admin",
  "about",
  "help",
  "support",
  "contact",
  "static",
  "assets",
  "public",
  "status",
  "health",
  "healthz",
  "readyz",
  "metrics",
  "well-known",
  "robots",
  "sitemap",
  "favicon",
  "security",
  "privacy",
  "terms",
  "pricing",
  "blog",
  "changelog",
  "cdn",
  "mail",
  "www",
  "app",
  "reposphere",
  "system",
  "root",
  "null",
  "undefined",
  "anonymous",
]);

export function isReservedUsername(rawUsername: string): boolean {
  return RESERVED_USERNAMES.has(rawUsername.trim().toLowerCase());
}

export function validateUsername(rawUsername: string): string {
  const normalized = rawUsername.trim().toLowerCase();
  if (!USERNAME_REGEX.test(normalized)) {
    throw new CoreValidationError(
      "INVALID_USERNAME",
      "Username must be 3-39 lowercase letters, numbers, or hyphens"
    );
  }
  if (RESERVED_USERNAMES.has(normalized)) {
    throw new CoreValidationError(
      "RESERVED_USERNAME",
      `Username '${normalized}' is reserved`
    );
  }
  return normalized;
}

/**
 * Branch names intentionally forbid '/' so URL route parameters like
 * `/repos/:owner/:name/tree/:ref/*path` and `/blob/:ref/*path` remain unambiguous.
 */
export const BRANCH_NAME_REGEX = /^[A-Za-z0-9._-]{1,120}$/;

export function validateBranchNameCore(rawName: string): string {
  const name = rawName.trim();
  if (
    !BRANCH_NAME_REGEX.test(name) ||
    name.startsWith(".") ||
    name.includes("..") ||
    name.endsWith(".lock")
  ) {
    throw new CoreValidationError(
      "INVALID_BRANCH_NAME",
      `Invalid branch name '${rawName}' (slashes '/' are forbidden)`
    );
  }
  return name;
}
