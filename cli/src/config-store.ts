import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { atomicWriteFile, safeReadJson } from "./fs-utils";
import {
  CliError,
  type CredentialsFile,
  type ProfileCredentials,
  type RemoteSpec,
} from "./types";

const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function resolveConfigDir(): string {
  const override = process.env.REPOSPHERE_CONFIG_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), ".config");
  return path.join(base, "reposphere");
}

export function getCredentialsPath(): string {
  return path.join(resolveConfigDir(), "credentials.json");
}

export function validateApiUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CliError("INVALID_API_URL", `Invalid API URL: ${rawUrl}`);
  }

  if (parsed.protocol === "https:") {
    return parsed.origin;
  }

  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    if (LOCALHOST_HOSTS.has(host)) {
      return parsed.origin;
    }
    throw new CliError(
      "INSECURE_API_URL",
      `Refusing non-HTTPS API URL '${parsed.origin}'. Use HTTPS for all non-localhost servers.`
    );
  }

  throw new CliError(
    "INVALID_API_URL",
    `Unsupported URL protocol '${parsed.protocol}'; only HTTPS (or HTTP for localhost) is allowed.`
  );
}

export function saveCredentials(params: {
  apiUrl: string;
  token: string;
  profile?: string;
}): string {
  const profile = params.profile?.trim() || "default";
  const normalizedUrl = validateApiUrl(params.apiUrl);
  const token = params.token.trim();
  if (!token) {
    throw new CliError("EMPTY_TOKEN", "Token must not be empty");
  }

  const configDir = resolveConfigDir();
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    fs.chmodSync(configDir, 0o700);
  }

  const credPath = getCredentialsPath();
  const existing = safeReadJson<CredentialsFile>(credPath);
  const file: CredentialsFile = existing ?? {
    version: 1,
    activeProfile: profile,
    profiles: {},
  };

  file.activeProfile = profile;
  file.profiles[profile] = {
    apiUrl: normalizedUrl,
    token,
    updatedAt: new Date().toISOString(),
  };

  atomicWriteFile(credPath, JSON.stringify(file, null, 2) + "\n", 0o600);
  return credPath;
}

export function loadCredentials(profile?: string): ProfileCredentials | null {
  const credPath = getCredentialsPath();
  if (!fs.existsSync(credPath)) return null;

  if (process.platform !== "win32") {
    const stat = fs.statSync(credPath);
    if ((stat.mode & 0o077) !== 0) {
      throw new CliError(
        "INSECURE_CONFIG_PERMISSIONS",
        `Credentials file ${credPath} has overly permissive mode; run 'chmod 600 ${credPath}' and retry.`
      );
    }
  }

  const file = safeReadJson<CredentialsFile>(credPath);
  if (!file || !file.profiles) return null;

  const targetProfile = profile || file.activeProfile || "default";
  const entry = file.profiles[targetProfile];
  if (!entry) return null;

  return {
    apiUrl: validateApiUrl(entry.apiUrl),
    token: entry.token,
    updatedAt: entry.updatedAt,
  };
}

export async function readTokenSecurely(options: {
  tokenStdin?: boolean;
}): Promise<string> {
  const envToken = process.env.REPOSPHERE_TOKEN?.trim();
  if (envToken && !options.tokenStdin) {
    return envToken;
  }

  if (options.tokenStdin || !process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    const token = Buffer.concat(chunks).toString("utf8").trim();
    if (!token) {
      throw new CliError(
        "EMPTY_TOKEN",
        "No token read from stdin. Pipe your PAT or set REPOSPHERE_TOKEN."
      );
    }
    return token;
  }

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    const stdin = process.stdin;
    const origRawMode = stdin.isRaw;

    process.stderr.write("Personal Access Token (hidden): ");
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
    }

    let input = "";
    const onData = (buf: Buffer) => {
      const ch = buf.toString("utf8");
      if (ch === "\n" || ch === "\r" || ch === "\u0004") {
        cleanup();
        process.stderr.write("\n");
        const trimmed = input.trim();
        if (!trimmed) {
          reject(new CliError("EMPTY_TOKEN", "Token must not be empty"));
        } else {
          resolve(trimmed);
        }
      } else if (ch === "\u0003") {
        cleanup();
        process.stderr.write("\n");
        reject(new CliError("ABORTED", "Login cancelled", 130));
      } else if (ch === "\u007f" || ch === "\b") {
        input = input.slice(0, -1);
      } else {
        input += ch;
      }
    };

    const cleanup = () => {
      stdin.removeListener("data", onData);
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(Boolean(origRawMode));
      }
      rl.close();
    };

    stdin.on("data", onData);
  });
}

export function parseRemoteTarget(
  rawRemote: string,
  fallbackApiUrl?: string
): RemoteSpec {
  const trimmed = rawRemote.trim().replace(/\.git$/i, "").replace(/\/+$/, "");

  if (trimmed.includes("://")) {
    const parsed = new URL(trimmed);
    const apiUrl = validateApiUrl(parsed.origin);
    const segments = parsed.pathname.split("/").filter(Boolean);

    // Supports <origin>/<owner>/<name> and <origin>/api/v1/repos/<owner>/<name>
    let owner: string | undefined;
    let name: string | undefined;
    if (
      segments.length >= 5 &&
      segments[0] === "api" &&
      segments[1] === "v1" &&
      segments[2] === "repos"
    ) {
      owner = segments[3];
      name = segments[4];
    } else if (segments.length >= 2) {
      owner = segments[segments.length - 2];
      name = segments[segments.length - 1];
    }

    if (!owner || !name) {
      throw new CliError(
        "INVALID_REMOTE",
        `Remote URL must end with <owner>/<repoName>: ${rawRemote}`
      );
    }

    return { apiUrl, owner: owner.toLowerCase(), name };
  }

  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new CliError(
      "INVALID_REMOTE",
      `Remote must be <owner>/<repo> or an https://<host>/<owner>/<repo> URL: ${rawRemote}`
    );
  }
  if (!fallbackApiUrl) {
    throw new CliError(
      "NOT_LOGGED_IN",
      "No API URL found. Run 'reposphere login --api <url>' first or pass full remote URL."
    );
  }

  return {
    apiUrl: validateApiUrl(fallbackApiUrl),
    owner: parts[0]!.toLowerCase(),
    name: parts[1]!,
  };
}
