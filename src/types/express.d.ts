import "express";

declare module "express-serve-static-core" {
  interface Request {
    requestId?: string;
    user?: {
      id: string;
      role?: "user" | "admin";
    } | null;
  }
}
