import { USERNAME_REGEX, isReservedUsername } from "@reposphere/core";
import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyQuerySchema } from "../../schemas/common.schemas";

export const usernameParamsSchema = {
  params: z
    .object({
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(USERNAME_REGEX, "Invalid username"),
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

export const userActivitySchema = {
  params: usernameParamsSchema.params,
  query: z
    .object({
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "from must be YYYY-MM-DD").optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "to must be YYYY-MM-DD").optional(),
    })
    .strict(),
};

export const updateMeSchema = {
  body: z
    .object({
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          USERNAME_REGEX,
          "Username must be 3-39 lowercase letters, numbers, or hyphens"
        )
        .refine(
          (value) => !isReservedUsername(value),
          "This username is reserved"
        )
        .optional(),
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
      (data) =>
        data.username !== undefined ||
        data.bio !== undefined ||
        data.avatarUrl !== undefined,
      {
        message:
          "At least one updatable field (username, bio, or avatarUrl) is required",
      }
    ),
  query: emptyQuerySchema,
};

