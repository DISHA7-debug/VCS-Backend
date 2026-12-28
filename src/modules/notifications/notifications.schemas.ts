import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyBodySchema, emptyQuerySchema, objectIdSchema } from "../../schemas/common.schemas";

export const listNotificationsSchema = {
  query: z
    .object({
      unreadOnly: z
        .enum(["true", "false", "1", "0"])
        .optional()
        .transform((v) => v === "true" || v === "1"),
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
  body: emptyBodySchema.optional(),
};

export const markNotificationReadSchema = {
  params: z
    .object({
      id: objectIdSchema,
    })
    .strict(),
  body: emptyBodySchema.optional(),
  query: emptyQuerySchema,
};

export const markAllReadSchema = {
  body: emptyBodySchema.optional(),
  query: emptyQuerySchema,
};
