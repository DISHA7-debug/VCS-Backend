import { LIMITS } from "../../config/constants";
import { emptyQuerySchema } from "../../schemas/legacy.schemas";
import { z } from "zod";
import { ownerRepoParamsSchema } from "../repos/repos.schemas";

const sha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "Hash must be a 64-character lowercase SHA-256 hex string");

const refSchema = z.string().trim().min(1).max(120);

const wildcardPathSchema = z.union([z.string(), z.array(z.string())]);

export const listCommitsSchema = {
  params: ownerRepoParamsSchema.params,
  query: z
    .object({
      branch: refSchema.optional(),
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};

export const commitDetailSchema = {
  params: ownerRepoParamsSchema.params
    .extend({
      hash: sha256Schema,
    })
    .strict(),
  query: emptyQuerySchema,
};

export const treeReadSchema = {
  params: ownerRepoParamsSchema.params
    .extend({
      ref: refSchema,
      path: wildcardPathSchema.optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const blobReadSchema = {
  params: ownerRepoParamsSchema.params
    .extend({
      ref: refSchema,
      path: wildcardPathSchema,
    })
    .strict(),
  query: z
    .object({
      download: z.enum(["0", "1", "true", "false"]).optional(),
      raw: z.enum(["0", "1", "true", "false"]).optional(),
    })
    .strict(),
};

export const compareReadSchema = {
  params: ownerRepoParamsSchema.params
    .extend({
      range: z.string().trim().min(5).max(300),
    })
    .strict(),
  query: emptyQuerySchema,
};
