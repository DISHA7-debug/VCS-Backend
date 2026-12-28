import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyBodySchema, emptyQuerySchema } from "../../schemas/common.schemas";
import { repoScopedParamsSchema } from "../issues/issues.schemas";

export const pullNumberParamsSchema = repoScopedParamsSchema.extend({
  number: z.coerce.number().int().positive(),
});

export const listPullsSchema = {
  params: repoScopedParamsSchema,
  query: z
    .object({
      state: z.enum(["open", "merged", "closed"]).optional(),
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};

export const createPullSchema = {
  params: repoScopedParamsSchema,
  body: z
    .object({
      title: z.string().trim().min(1).max(200),
      body: z.string().max(LIMITS.ISSUE_BODY_MAX_BYTES).optional(),
      sourceBranch: z.string().trim().min(1).max(120),
      targetBranch: z.string().trim().min(1).max(120),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const getPullSchema = {
  params: pullNumberParamsSchema,
  query: emptyQuerySchema,
};

export const updatePullSchema = {
  params: pullNumberParamsSchema,
  body: z
    .object({
      title: z.string().trim().min(1).max(200).optional(),
      body: z.string().max(LIMITS.ISSUE_BODY_MAX_BYTES).optional(),
      state: z.enum(["open", "closed"]).optional(),
    })
    .strict()
    .refine(
      (data) => data.title !== undefined || data.body !== undefined || data.state !== undefined,
      { message: "At least one updatable field is required" }
    ),
  query: emptyQuerySchema,
};

export const mergePullSchema = {
  params: pullNumberParamsSchema,
  body: emptyBodySchema.optional(),
  query: emptyQuerySchema,
};
