import type http from "node:http";
import { Server as SocketIOServer } from "socket.io";
import { UserModel } from "../db/models/User";
import { parseAllowedOrigins } from "../middleware/security";
import { verifyAccessToken } from "../modules/auth/tokens";

export type NotificationEmitterFn = (userId: string, payload: unknown) => void;

let activeEmitter: NotificationEmitterFn | null = null;

export function setNotificationEmitter(fn: NotificationEmitterFn | null): void {
  activeEmitter = fn;
}

export function emitNotificationToUser(userId: string, payload: unknown): void {
  activeEmitter?.(userId, payload);
}

export function userNotificationRoom(userId: string): string {
  return `user:${userId}`;
}

function extractSocketToken(socket: {
  handshake: {
    auth?: Record<string, unknown>;
    headers?: Record<string, unknown>;
  };
}): string | null {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === "string" && authToken.trim()) {
    return authToken.trim();
  }
  const authHeader = socket.handshake.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim() || null;
  }
  return null;
}

export function attachSocketServer(httpServer: http.Server, corsOrigins?: string): SocketIOServer {
  const allowedOrigins = parseAllowedOrigins(corsOrigins);
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const token = extractSocketToken(socket);
      if (!token) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      const payload = verifyAccessToken(token);
      if (!payload) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      const user = await UserModel.findById(payload.sub).select("tokenVersion").lean<{
        _id: unknown;
        tokenVersion?: number;
      } | null>();
      if (!user || (user.tokenVersion ?? 0) !== payload.ver) {
        next(new Error("UNAUTHORIZED"));
        return;
      }

      const userId = String(user._id);
      socket.data.userId = userId;
      await socket.join(userNotificationRoom(userId));
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  setNotificationEmitter((userId, payload) => {
    io.to(userNotificationRoom(userId)).emit("notification", payload);
  });

  return io;
}
