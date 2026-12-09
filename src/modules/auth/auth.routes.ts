import { Router } from "express";
import { validate } from "../../middleware/validate";
import { rateLimiters, type RateLimiters } from "../../middleware/rateLimit";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  emptyAuthSchema,
  loginSchema,
  registerSchema,
} from "./auth.schemas";
import {
  loginController,
  logoutAllController,
  logoutController,
  refreshController,
  registerController,
} from "./auth.controller";

export function createAuthRouter(limiters: RateLimiters = rateLimiters): Router {
  const authRouter = Router();

  authRouter.post(
    "/register",
    limiters.strict,
    validate(registerSchema),
    asyncHandler(registerController)
  );
  authRouter.post(
    "/login",
    limiters.strict,
    validate(loginSchema),
    limiters.accountLogin,
    asyncHandler(loginController)
  );
  authRouter.post(
    "/refresh",
    limiters.medium,
    validate(emptyAuthSchema),
    asyncHandler(refreshController)
  );
  authRouter.post(
    "/logout",
    limiters.medium,
    validate(emptyAuthSchema),
    asyncHandler(logoutController)
  );
  authRouter.post(
    "/logout-all",
    limiters.medium,
    validate(emptyAuthSchema),
    asyncHandler(logoutAllController)
  );

  return authRouter;
}

export default createAuthRouter();
