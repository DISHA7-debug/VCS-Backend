import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyQuerySchema } from "../../schemas/legacy.schemas";

export const usernameParamsSchema = {
  params: z
    .object({
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9-]{3,39}$/, "Invalid username"),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const listUserReposSchema = {
  params: usernameParamsSchema.params,
  query: z
    .object({
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
};

export const updateMeSchema = {
  body: z
    .object({
      bio: z.string().trim().max(300).optional(),
      avatarUrl: z
        .string()
        .trim()
        .max(500)
        .refine(
          (val) =>
            val === "" ||
            val.startsWith("https://") ||
            val.startsWith("http://"),
          "Avatar URL must start with http:// or https://"
        )
        .optional(),
    })
    .strict()
    .refine(
      (data) => data.bio !== undefined || data.avatarUrl !== undefined,
      { message: "At least one updatable field (bio or avatarUrl) is required" }
    ),
  query: emptyQuerySchema,
};
