import * as Sentry from "@sentry/node";
import { logger } from "../config/logger";

let sentryInitialized = false;

export function initSentry(): boolean {
  if (sentryInitialized) return true;

  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn || process.env.NODE_ENV === "test") {
    return false;
  }

  const parsedRate = Number(process.env.SENTRY_TRACES_SAMPLE_RATE);
  const tracesSampleRate =
    Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate <= 1 ? parsedRate : 0.1;

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || "development",
    tracesSampleRate,
    beforeSend(event) {
      if (event.request?.headers) {
        delete event.request.headers.authorization;
        delete event.request.headers.cookie;
        delete event.request.headers["x-csrf-token"];
      }
      return event;
    },
  });

  sentryInitialized = true;
  logger.info("Sentry observability enabled");
  return true;
}

export function isSentryInitialized(): boolean {
  return sentryInitialized;
}

export function captureApiException(
  err: unknown,
  context: { requestId?: string; method?: string; path?: string } = {}
): void {
  if (!sentryInitialized) return;
  Sentry.withScope((scope) => {
    if (context.requestId) scope.setTag("requestId", context.requestId);
    if (context.method) scope.setTag("http.method", context.method);
    if (context.path) scope.setTag("http.path", context.path);
    Sentry.captureException(err);
  });
}
