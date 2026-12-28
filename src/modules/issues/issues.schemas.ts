import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyBodySchema, emptyQuerySchema, objectIdSchema } from "../../schemas/common.schemas";

const repoNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "Invalid repository name");

const usernameParamSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]{3,39}$/, "Invalid username");

export const repoScopedParamsSchema = z
  .object({
    owner: usernameParamSchema,
    name: repoNameSchema,
  })
  .strict();

export const issueNumberParamsSchema = z
  .object({
    owner: usernameParamSchema,
    name: repoNameSchema,
    number: z.coerce.number().int().positive(),
  })
  .strict();

export const listV1IssuesSchema = {
  params: repoScopedParamsSchema,
  query: z
    .object({
      state: z.enum(["open", "closed"]).optional(),
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};

export const createV1IssueSchema = {
  params: repoScopedParamsSchema,
  body: z
    .object({
      title: z.string().trim().min(1).max(200),
      body: z.string().max(LIMITS.ISSUE_BODY_MAX_BYTES).optional(),
      labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      assignees: z.array(objectIdSchema).max(10).optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const getV1IssueSchema = {
  params: issueNumberParamsSchema,
  query: emptyQuerySchema,
};

export const updateV1IssueSchema = {
  params: issueNumberParamsSchema,
  body: z
    .object({
      title: z.string().trim().min(1).max(200).optional(),
      body: z.string().max(LIMITS.ISSUE_BODY_MAX_BYTES).optional(),
      state: z.enum(["open", "closed"]).optional(),
      labels: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
      assignees: z.array(objectIdSchema).max(10).optional(),
    })
    .strict()
    .refine(
      (data) =>
        data.title !== undefined ||
        data.body !== undefined ||
        data.state !== undefined ||
        data.labels !== undefined ||
        data.assignees !== undefined,
      { message: "At least one updatable field is required" }
    ),
  query: emptyQuerySchema,
};

export const listIssueCommentsSchema = {
  params: issueNumberParamsSchema,
  query: z
    .object({
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};

export const createIssueCommentSchema = {
  params: issueNumberParamsSchema,
  body: z
    .object({
      body: z.string().trim().min(1, "Comment body is required").max(LIMITS.ISSUE_BODY_MAX_BYTES),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const deleteIssueCommentSchema = {
  params: issueNumberParamsSchema.extend({
    commentId: objectIdSchema,
  }),
  body: emptyBodySchema.optional(),
  query: emptyQuerySchema,
};
