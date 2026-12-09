import { hashBlob } from "@reposphere/core";
import { validateApiUrl } from "./config-store";
import {
  CliError,
  type BlobDownloadUrlsResponse,
  type PresignedUploadTarget,
  type PullPlanResponse,
  type PushFinalizeResponse,
  type PushInitResponse,
  type RemoteSpec,
} from "./types";

const DEFAULT_CONCURRENCY = 6;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetryBackoff<T>(
  fn: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 150;

  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      const isRetryableHttp =
        status === undefined || status === 429 || status >= 500;
      if (!isRetryableHttp || attempt >= maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 50);
      await sleep(baseDelayMs * Math.pow(2, attempt) + jitter);
      attempt++;
    }
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

class HttpRequestError extends CliError {
  public readonly statusCode: number;

  constructor(statusCode: number, code: string, message: string) {
    super(code, message);
    this.statusCode = statusCode;
  }
}

async function requestJson<T>(params: {
  apiUrl: string;
  method: "GET" | "POST";
  path: string;
  token?: string;
  body?: unknown;
}): Promise<T> {
  const base = validateApiUrl(params.apiUrl);
  const url = `${base}${params.path}`;

  return withRetryBackoff(async () => {
    const headers: Record<string, string> = {};
    if (params.token) {
      headers.Authorization = `Bearer ${params.token}`;
    }
    if (params.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(url, {
      method: params.method,
      headers,
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }

    if (!res.ok) {
      const errObj = parsed.error as
        | { code?: string; message?: string }
        | undefined;
      throw new HttpRequestError(
        res.status,
        errObj?.code || `HTTP_${res.status}`,
        errObj?.message || `API request failed with status ${res.status}`
      );
    }

    return parsed as T;
  });
}

export async function apiPushInit(params: {
  remote: RemoteSpec;
  token: string;
  branch: string;
  expectedOldHead: string | null;
  newHead: string;
  commits: unknown[];
}): Promise<PushInitResponse> {
  return requestJson<PushInitResponse>({
    apiUrl: params.remote.apiUrl,
    method: "POST",
    path: `/api/v1/repos/${encodeURIComponent(params.remote.owner)}/${encodeURIComponent(params.remote.name)}/push/init`,
    token: params.token,
    body: {
      branch: params.branch,
      expectedOldHead: params.expectedOldHead,
      newHead: params.newHead,
      commits: params.commits.map((c) => {
        const obj = c as Record<string, unknown>;
        return {
          hash: obj.hash,
          parents: obj.parents,
          treeHash: obj.treeHash,
          tree: obj.tree,
          author: obj.author,
          message: obj.message,
        };
      }),
    },
  });
}

export async function apiPushFinalize(params: {
  remote: RemoteSpec;
  token: string;
  pushId: string;
  branch: string;
  expectedOldHead: string | null;
  newHead: string;
  commits: unknown[];
}): Promise<PushFinalizeResponse> {
  return requestJson<PushFinalizeResponse>({
    apiUrl: params.remote.apiUrl,
    method: "POST",
    path: `/api/v1/repos/${encodeURIComponent(params.remote.owner)}/${encodeURIComponent(params.remote.name)}/push/finalize`,
    token: params.token,
    body: {
      pushId: params.pushId,
      branch: params.branch,
      expectedOldHead: params.expectedOldHead,
      newHead: params.newHead,
      commits: params.commits.map((c) => {
        const obj = c as Record<string, unknown>;
        return {
          hash: obj.hash,
          parents: obj.parents,
          treeHash: obj.treeHash,
          tree: obj.tree,
          author: obj.author,
          message: obj.message,
        };
      }),
    },
  });
}

export async function apiPullPlan(params: {
  remote: RemoteSpec;
  token?: string;
  branch: string;
  have: string | null;
}): Promise<PullPlanResponse> {
  const qs = new URLSearchParams({
    branch: params.branch,
    have: params.have ?? "null",
  });
  return requestJson<PullPlanResponse>({
    apiUrl: params.remote.apiUrl,
    method: "GET",
    path: `/api/v1/repos/${encodeURIComponent(params.remote.owner)}/${encodeURIComponent(params.remote.name)}/pull/plan?${qs.toString()}`,
    token: params.token,
  });
}

export async function apiGetBlobDownloadUrls(params: {
  remote: RemoteSpec;
  token?: string;
  hashes: readonly string[];
}): Promise<BlobDownloadUrlsResponse["urls"]> {
  const results: BlobDownloadUrlsResponse["urls"] = [];
  for (let i = 0; i < params.hashes.length; i += 200) {
    const chunk = params.hashes.slice(i, i + 200);
    const res = await requestJson<BlobDownloadUrlsResponse>({
      apiUrl: params.remote.apiUrl,
      method: "POST",
      path: `/api/v1/repos/${encodeURIComponent(params.remote.owner)}/${encodeURIComponent(params.remote.name)}/blobs/download-urls`,
      token: params.token,
      body: { hashes: chunk },
    });
    results.push(...res.urls);
  }
  return results;
}

export async function uploadBlobsInParallel(
  targets: readonly PresignedUploadTarget[],
  readBlob: (hash: string) => Buffer,
  concurrency = DEFAULT_CONCURRENCY
): Promise<void> {
  await mapWithConcurrency(targets, concurrency, async (target) => {
    const payload = readBlob(target.hash);
    await withRetryBackoff(async () => {
      const res = await fetch(target.putUrl, {
        method: "PUT",
        headers: target.requiredHeaders,
        body: new Uint8Array(payload),
      });
      if (!res.ok) {
        throw new HttpRequestError(
          res.status,
          `S3_PUT_${res.status}`,
          `Failed uploading blob ${target.hash} (HTTP ${res.status})`
        );
      }
    });
  });
}

export async function downloadAndVerifyBlobsInParallel(
  targets: readonly BlobDownloadUrlsResponse["urls"][number][],
  storeVerifiedBlob: (hash: string, content: Buffer) => void,
  concurrency = DEFAULT_CONCURRENCY
): Promise<void> {
  await mapWithConcurrency(targets, concurrency, async (target) => {
    const bytes = await withRetryBackoff(async () => {
      const res = await fetch(target.getUrl);
      if (!res.ok) {
        throw new HttpRequestError(
          res.status,
          `S3_GET_${res.status}`,
          `Failed downloading blob ${target.hash} (HTTP ${res.status})`
        );
      }
      return Buffer.from(await res.arrayBuffer());
    });

    const computedHash = hashBlob(bytes);
    if (computedHash !== target.hash) {
      throw new CliError(
        "BLOB_HASH_MISMATCH",
        `Downloaded blob checksum mismatch for ${target.hash} (got ${computedHash})`
      );
    }

    storeVerifiedBlob(target.hash, bytes);
  });
}
