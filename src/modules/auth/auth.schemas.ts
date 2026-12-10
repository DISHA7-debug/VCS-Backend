import { USERNAME_REGEX, isReservedUsername } from "@reposphere/core";
import { z } from "zod";
import { emptyQuerySchema } from "../../schemas/common.schemas";

export const registerSchema = {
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

export const verifyEmailSchema = {
  body: z
    .object({
      token: z.string().trim().min(16).max(256),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const resendVerificationSchema = {
  body: z
    .object({
      email: z.string().trim().toLowerCase().email().optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const forgotPasswordSchema = {
  body: z
    .object({
      email: z.string().trim().toLowerCase().email(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const resetPasswordSchema = {
  body: z
    .object({
      token: z.string().trim().min(16).max(256),
      password: z.string().min(10).max(128),
    })
    .strict(),
  query: emptyQuerySchema,
};
