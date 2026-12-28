import mongoose from "mongoose";

export interface ConnectDatabaseOptions {
  autoIndex?: boolean;
}

export async function connectDatabase(
  uri: string,
  options: ConnectDatabaseOptions = {}
): Promise<typeof mongoose> {
  mongoose.set("strictQuery", true);
  return mongoose.connect(uri, {
    maxPoolSize: 25,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 30000,
    ...(options.autoIndex !== undefined ? { autoIndex: options.autoIndex } : {}),
  });
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

export function isDatabaseReady(): boolean {
  return mongoose.connection.readyState === 1;
}
