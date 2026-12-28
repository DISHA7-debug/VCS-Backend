import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyBodySchema, emptyQuerySchema } from "../../schemas/common.schemas";

const repoNameSchema = z
  .string()
  .trim()
  .regex(
    /^[A-Za-z0-9._-]{1,100}$/,
    "Repository name must be 1-100 characters using letters, numbers, '.', '_', or '-'"
  );

const usernameParamSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]{3,39}$/, "Invalid username");

export const ownerRepoParamsSchema = {
  params: z
    .object({
      owner: usernameParamSchema,
      name: repoNameSchema,
    })
    .strict(),
  query: emptyQuerySchema,
};

export const listPublicReposSchema = {
  query: z
    .object({
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
      q: z.string().trim().max(100).optional(),
      sort: z.enum(["recent", "stars"]).optional(),
    })
    .strict(),
};

export const createV1RepoSchema = {
  body: z
    .object({
      name: repoNameSchema,
      description: z.string().trim().max(1000).optional(),
      visibility: z.enum(["public", "private"]).optional(),
      defaultBranch: z.string().trim().min(1).max(120).optional(),
      topics: z.array(z.string().trim().toLowerCase().min(1).max(50)).max(20).optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const updateV1RepoSchema = {
  params: ownerRepoParamsSchema.params,
  body: z
    .object({
      description: z.string().trim().max(1000).optional(),
      visibility: z.enum(["public", "private"]).optional(),
      defaultBranch: z.string().trim().min(1).max(120).optional(),
      topics: z.array(z.string().trim().toLowerCase().min(1).max(50)).max(20).optional(),
    })
    .strict()
    .refine(
      (data) =>
        data.description !== undefined ||
        data.visibility !== undefined ||
        data.defaultBranch !== undefined ||
        data.topics !== undefined,
      { message: "At least one updatable field is required" }
    ),
  query: emptyQuerySchema,
};

export const upsertCollaboratorSchema = {
  params: z
    .object({
      owner: usernameParamSchema,
      name: repoNameSchema,
      username: usernameParamSchema,
    })
    .strict(),
  body: z
    .object({
      role: z.enum(["read", "write"]),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const removeCollaboratorSchema = {
  params: z
    .object({
      owner: usernameParamSchema,
      name: repoNameSchema,
      username: usernameParamSchema,
    })
    .strict(),
  body: emptyBodySchema.optional(),
  query: emptyQuerySchema,
};

export const listRepoStargazersSchema = {
  params: ownerRepoParamsSchema.params,
  query: z
    .object({
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};
