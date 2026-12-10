import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { rateLimiters, type RateLimiters } from "../../middleware/rateLimit";
import { asyncHandler } from "../../utils/asyncHandler";
import {
  emptyAuthSchema,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from "./auth.schemas";
import {
  forgotPasswordController,
  loginController,
  logoutAllController,
  logoutController,
  refreshController,
  registerController,
  resendVerificationController,
  resetPasswordController,
  verifyEmailController,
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
    limiters.refresh,
    limiters.refreshFailures,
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
  authRouter.post(
    "/verify-email",
    limiters.strict,
    validate(verifyEmailSchema),
    asyncHandler(verifyEmailController)
  );
  authRouter.post(
    "/resend-verification",
    limiters.strict,
    authenticate({ optional: true }),
    validate(resendVerificationSchema),
    asyncHandler(resendVerificationController)
  );
  authRouter.post(
    "/forgot-password",
    limiters.strict,
    validate(forgotPasswordSchema),
    asyncHandler(forgotPasswordController)
  );
  authRouter.post(
    "/reset-password",
    limiters.strict,
    validate(resetPasswordSchema),
    asyncHandler(resetPasswordController)
  );

  return authRouter;
}

export default createAuthRouter();
