import type { FileMode, TreeEntry } from "@reposphere/core";

export class CliError extends Error {
  public readonly code: string;
  public readonly exitCode: number;

  constructor(code: string, message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface ProfileCredentials {
  apiUrl: string;
  token: string;
  updatedAt: string;
}

export interface CredentialsFile {
  version: 1;
  activeProfile: string;
  profiles: Record<string, ProfileCredentials>;
}

export interface RemoteSpec {
  apiUrl: string;
  owner: string;
  name: string;
}

export interface RepoConfig {
  version: 1;
  defaultBranch: string;
  remote?: RemoteSpec;
  author?: {
    name: string;
    email: string;
  };
}

export type HeadState =
  | { type: "ref"; branch: string }
  | { type: "detached"; hash: string };

export type StagingEntry =
  | {
      path: string;
      mode: FileMode;
      blob: string;
      size: number;
      deleted?: false;
    }
  | {
      path: string;
      deleted: true;
    };

export interface StagingIndex {
  version: 1;
  entries: Record<string, StagingEntry>;
}

export interface LocalCommit {
  hash: string;
  parents: string[];
  treeHash: string;
  tree: TreeEntry[];
  author: {
    name: string;
    email: string;
    timestampSeconds: number;
  };
  message: string;
  committedAt: string;
}

export interface PresignedUploadTarget {
  hash: string;
  size: number;
  putUrl: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}

export interface PushInitResponse {
  pushId: string;
  branch: string;
  expectedOldHead: string | null;
  knownCommits: string[];
  reservedBytes: number;
  missingBlobs: PresignedUploadTarget[];
}

export interface PushFinalizeResponse {
  branch: string;
  head: string;
  commitsCount: number;
  addedBytes: number;
}

export interface PullPlanResponse {
  branch: string;
  head: string | null;
  commits: LocalCommit[];
  blobHashes: string[];
}

export interface BlobDownloadUrlsResponse {
  urls: Array<{
    hash: string;
    sizeBytes: number;
    getUrl: string;
    expiresInSeconds: number;
  }>;
}
