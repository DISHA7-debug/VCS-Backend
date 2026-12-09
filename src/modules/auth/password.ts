import argon2 from "argon2";
import { ApiError } from "../../utils/apiError";

const COMMON_PASSWORDS = new Set([
  "password123",
  "password1234",
  "1234567890",
  "123456789012",
  "qwerty12345",
  "qwertyuiop",
  "letmein1234",
  "admin12345",
  "welcome1234",
  "iloveyou123",
  "abcdefghij",
  "0000000000",
]);

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  raw: false,
} as const;

// Precomputed valid argon2id hash used to perform constant-time verification for unknown emails.
const DUMMY_ARGON2_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$bXlzdGF0aWNkdW1teXNhbHQ$6mT4aJ9m8r0T2z4P3W2v8A8kX0W8N4R5y7U1i3O5p7Q";

export function validatePasswordStrength(password: string): void {
  if (password.length < 10) {
    throw ApiError.badRequest(
      "WEAK_PASSWORD",
      "Password must be at least 10 characters long"
    );
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    throw ApiError.badRequest(
      "WEAK_PASSWORD",
      "Password is too common; choose a stronger password"
    );
  }
  if (/^(.)\1+$/.test(password)) {
    throw ApiError.badRequest(
      "WEAK_PASSWORD",
      "Password must not consist of a single repeated character"
    );
  }
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export async function verifyDummyPassword(plain: string): Promise<boolean> {
  return verifyPassword(DUMMY_ARGON2_HASH, plain);
}
