import { Router } from "express";
import { authenticate, requireJwtOnly } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { asyncHandler } from "../../utils/asyncHandler";
import { emptyAuthSchema } from "../auth/auth.schemas";
import { createPatSchema, patIdParamsSchema } from "./tokens.schemas";
import {
  createPatController,
  listPatsController,
  revokePatController,
} from "./tokens.controller";

export function createPatRouter(): Router {
  const router = Router();

  router.get(
    "/",
    authenticate(),
    requireJwtOnly(),
    validate(emptyAuthSchema),
    asyncHandler(listPatsController)
  );
  router.post(
    "/",
    authenticate(),
    requireJwtOnly(),
    validate(createPatSchema),
    asyncHandler(createPatController)
  );
  router.delete(
    "/:id",
    authenticate(),
    requireJwtOnly(),
    validate(patIdParamsSchema),
    asyncHandler(revokePatController)
  );

  return router;
}

export default createPatRouter();
