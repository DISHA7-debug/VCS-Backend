import { LIMITS } from "../../config/constants";
import { emptyQuerySchema } from "../../schemas/common.schemas";
import { z } from "zod";
import { ownerRepoParamsSchema } from "../repos/repos.schemas";

const sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Hash must be a 64-character lowercase SHA-256 hex string");

const objectIdSchema = z
  .string()
  .regex(/^[a-f0-9]{24}$/i, "Invalid id");

const branchNameSchema = z.string().trim().min(1).max(120);

const treeEntrySchema = z
  .object({
    mode: z.string().min(1).max(16),
    path: z.string().min(1).max(1024),
    blob: sha256Schema,
    size: z.number().int().min(0).max(LIMITS.MAX_FILE_SIZE_BYTES),
  })
  .strict();

const commitAuthorSchema = z
  .object({
    name: z.string().min(1).max(200),
    email: z.string().min(1).max(320),
    timestampSeconds: z.number().int().min(0),
  })
  .strict();

export const commitPayloadSchema = z
  .object({
    hash: sha256Schema,
    parents: z.array(sha256Schema).max(16),
    treeHash: sha256Schema,
    tree: z.array(treeEntrySchema).max(LIMITS.MAX_FILES_PER_COMMIT),
    author: commitAuthorSchema,
    message: z.string().max(65536),
  })
  .strict();

const blobSizeEntrySchema = z
  .object({
    hash: sha256Schema,
    size: z.number().int().min(0).max(LIMITS.MAX_FILE_SIZE_BYTES),
  })
  .strict();

export const pushInitSchema = {
  params: ownerRepoParamsSchema.params,
  query: emptyQuerySchema,
  body: z
    .object({
      branch: branchNameSchema,
      expectedOldHead: sha256Schema.nullable(),
      newHead: sha256Schema.optional(),
      commits: z.array(commitPayloadSchema).min(1).max(LIMITS.MAX_COMMITS_PER_PUSH),
      blobs: z
        .array(blobSizeEntrySchema)
        .max(LIMITS.MAX_BLOBS_PER_PRESIGN_CALL)
        .optional(),
      blobHashes: z
        .array(sha256Schema)
        .max(LIMITS.MAX_BLOBS_PER_PRESIGN_CALL)
        .optional(),
    })
    .strict(),
};

export const pushFinalizeSchema = {
  params: ownerRepoParamsSchema.params,
  query: emptyQuerySchema,
  body: z
    .object({
      pushId: objectIdSchema,
      branch: branchNameSchema,
      expectedOldHead: sha256Schema.nullable(),
      newHead: sha256Schema,
      commits: z.array(commitPayloadSchema).min(1).max(LIMITS.MAX_COMMITS_PER_PUSH),
    })
    .strict(),
};

export const pullPlanSchema = {
  params: ownerRepoParamsSchema.params,
  query: z
    .object({
      branch: branchNameSchema.optional(),
      have: z.union([sha256Schema, z.literal("null"), z.literal("")]).optional(),
    })
    .strict(),
};

export const blobDownloadUrlsSchema = {
  params: ownerRepoParamsSchema.params,
  query: emptyQuerySchema,
  body: z
    .object({
      hashes: z
        .array(sha256Schema)
        .min(1)
        .max(LIMITS.MAX_BLOBS_PER_PRESIGN_CALL),
    })
    .strict(),
};
