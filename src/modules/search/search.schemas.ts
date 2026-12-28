import { z } from "zod";
import { LIMITS } from "../../config/constants";
import { emptyBodySchema } from "../../schemas/common.schemas";

export const searchSchema = {
  query: z
    .object({
      q: z.string().trim().min(1, "Search query is required").max(120),
      type: z.enum(["all", "repos", "users"]).default("all"),
      cursor: z.string().max(512).optional(),
      limit: z.coerce.number().int().min(1).max(LIMITS.PAGE_MAX_LIMIT).optional(),
    })
    .strict(),
  body: emptyBodySchema,
};
