import { Router } from "express";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { emptyAuthSchema, sessionParamsSchema } from "./auth.schemas";
import {
  listSessionsController,
  revokeSessionController,
} from "./auth.controller";
import { requireSessionAuth } from "./requireSessionAuth";

export function createSessionsRouter(): Router {
  const router = Router();

  router.get(
    "/sessions",
    requireSessionAuth,
    validate(emptyAuthSchema),
    asyncHandler(listSessionsController)
  );
  router.delete(
    "/sessions/:familyId",
    requireSessionAuth,
    validate(sessionParamsSchema),
    asyncHandler(revokeSessionController)
  );

  return router;
}

export default createSessionsRouter();
