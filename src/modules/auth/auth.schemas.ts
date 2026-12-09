import { z } from "zod";
import { emptyQuerySchema } from "../../schemas/legacy.schemas";

export const registerSchema = {
  body: z
    .object({
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(
          /^[a-z0-9-]{3,39}$/,
          "Username must be 3-39 lowercase letters, numbers, or hyphens"
        ),
      email: z.string().trim().toLowerCase().email(),
      password: z.string().min(10).max(128),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const loginSchema = {
  body: z
    .object({
      email: z.string().trim().toLowerCase().email(),
      password: z.string().min(1).max(128),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const emptyAuthSchema = {
  query: emptyQuerySchema,
};

export const sessionParamsSchema = {
  params: z.object({
    familyId: z.string().uuid("Invalid session family id"),
  }),
  query: emptyQuerySchema,
};
