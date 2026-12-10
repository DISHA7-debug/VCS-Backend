import { z } from "zod";

export const objectIdSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{24}$/, "Invalid ObjectId format");

export const emptyQuerySchema = z.object({}).strict();
export const emptyBodySchema = z.object({}).strict();
export const idParamsSchema = z.object({ id: objectIdSchema }).strict();
