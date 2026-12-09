import { z } from "zod";

export const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, "Invalid ObjectId format");

export const emptyQuerySchema = z.object({}).strict();
export const emptyBodySchema = z.object({}).strict();
export const idParamsSchema = z.object({ id: objectIdSchema }).strict();

export const signupSchema = {
  body: z
    .object({
      username: z.string().trim().min(3).max(39),
      email: z.string().trim().email(),
      password: z.string().min(6).max(128),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const loginSchema = {
  body: z
    .object({
      email: z.string().trim().email(),
      password: z.string().min(1).max(128),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const updateProfileSchema = {
  params: idParamsSchema,
  body: z
    .object({
      email: z.string().trim().email().optional(),
      password: z.string().min(6).max(128).optional(),
    })
    .strict()
    .refine((data) => data.email !== undefined || data.password !== undefined, {
      message: "At least one updatable field (email or password) is required",
    }),
  query: emptyQuerySchema,
};

export const createRepoSchema = {
  body: z
    .object({
      name: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9._-]{1,100}$/, "Invalid repository name"),
      description: z.string().max(1000).optional(),
      visibility: z.boolean().optional(),
      content: z.array(z.string()).optional(),
      issues: z.array(objectIdSchema).optional(),
      // Accepted for legacy Phase 0 test payload compatibility; ignored by controller
      owner: z.string().optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const repoNameParamsSchema = {
  params: z
    .object({
      name: z.string().trim().min(1).max(100),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const repoUserParamsSchema = {
  params: z
    .object({
      userID: objectIdSchema,
    })
    .strict(),
  query: emptyQuerySchema,
};

export const updateRepoSchema = {
  params: idParamsSchema,
  body: z
    .object({
      content: z.string().max(10000).optional(),
      description: z.string().max(1000).optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const createIssueSchema = {
  body: z
    .object({
      repoId: objectIdSchema.optional(),
      repository: objectIdSchema.optional(),
      title: z.string().trim().min(1).max(200),
      description: z.string().max(65536).optional(),
      status: z.enum(["open", "closed"]).optional(),
    })
    .strict()
    .refine((data) => Boolean(data.repoId || data.repository), {
      message: "repoId is required",
    }),
  query: emptyQuerySchema,
};

export const updateIssueSchema = {
  params: idParamsSchema,
  body: z
    .object({
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().max(65536).optional(),
      status: z.enum(["open", "closed"]).optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};
