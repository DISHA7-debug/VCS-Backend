import pino, { type DestinationStream, type Logger } from "pino";

export const LOGGER_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  "password",
  "passwordHash",
  "token",
  "refreshToken",
  "tokenHash",
  "*.password",
  "*.passwordHash",
  "*.token",
  "*.refreshToken",
  "*.tokenHash",
];

export function createLogger(destination?: DestinationStream): Logger {
  const level =
    process.env.LOG_LEVEL ||
    (process.env.NODE_ENV === "test" ? "silent" : "info");

  return pino(
    {
      level,
      redact: {
        paths: LOGGER_REDACT_PATHS,
        censor: "[REDACTED]",
      },
      base: {
        service: "reposphere-api",
      },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    destination
  );
}

export const logger = createLogger();
