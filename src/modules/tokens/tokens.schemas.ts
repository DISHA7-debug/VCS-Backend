import { z } from "zod";
import { PAT_SCOPES } from "../../db/models/PersonalAccessToken";
import { emptyQuerySchema, idParamsSchema } from "../../schemas/common.schemas";

export const createPatSchema = {
  body: z
    .object({
      name: z.string().trim().min(1).max(100),
      scopes: z
        .array(z.enum(PAT_SCOPES))
        .min(1, "At least one scope is required")
        .max(PAT_SCOPES.length)
        .transform((arr) => Array.from(new Set(arr))),
      expiresInDays: z.coerce.number().int().min(1).max(365).optional(),
    })
    .strict(),
  query: emptyQuerySchema,
};

export const patIdParamsSchema = {
  params: idParamsSchema,
  query: emptyQuerySchema,
};
