import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { emptyAuthSchema, sessionParamsSchema } from "./auth.schemas";
import {
  listSessionsController,
  revokeSessionController,
} from "./auth.controller";

export function createSessionsRouter(): Router {
  const router = Router();

  router.get(
    "/sessions",
    authenticate(),
    validate(emptyAuthSchema),
    asyncHandler(listSessionsController)
  );
  router.delete(
    "/sessions/:familyId",
    authenticate(),
    validate(sessionParamsSchema),
    asyncHandler(revokeSessionController)
  );

  return router;
}

export default createSessionsRouter();
