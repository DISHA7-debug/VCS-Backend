import type { NextFunction, Request, Response } from "express";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively strips MongoDB operator keys (`$...`), dotted keys (`a.b`),
 * and prototype-pollution keys.
 */
export function sanitizeValue(target: unknown): unknown {
  if (Array.isArray(target)) {
    return target.map((item) => sanitizeValue(item));
  }

  if (!isPlainObject(target)) {
    return target;
  }

  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(target)) {
    if (key.startsWith("$") || key.includes(".") || FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    clean[key] = sanitizeValue(target[key]);
  }

  return clean;
}

export function mongoSanitizeMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  if (req.body !== undefined) {
    req.body = sanitizeValue(req.body);
  }
  if (req.params) {
    const cleanParams = sanitizeValue(req.params) as Record<string, string>;
    for (const key of Object.keys(req.params)) {
      if (!(key in cleanParams)) {
        delete req.params[key];
      }
    }
  }
  if (req.query) {
    // Express 5 defines req.query as a prototype getter; shadow it on the request instance.
    const cleanQuery = sanitizeValue(req.query);
    Object.defineProperty(req, "query", {
      value: cleanQuery,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  next();
}
