import dotenv from "dotenv";
import { connectDatabase, disconnectDatabase } from "./connection";
import { ensureAllDatabaseIndexes } from "./ensureIndexes";

dotenv.config({ quiet: true });

async function main(): Promise<void> {
  const mongoUri = process.env.MONGODB_URI?.trim();
  if (!mongoUri) {
    process.stderr.write("MONGODB_URI is required\n");
    process.exit(1);
  }

  await connectDatabase(mongoUri, { autoIndex: false });
  try {
    const summary = await ensureAllDatabaseIndexes();
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    await disconnectDatabase();
  }
}

void main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
