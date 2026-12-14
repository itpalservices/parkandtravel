import { Prisma } from "../generated/prisma";
import { prisma } from "../lib/prisma";

/** Preference keys: letters, digits, dots, dashes and underscores (e.g. "bookingsTable.columns"). */
const KEY_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
/** A preference is small UI state; reject anything bigger. */
const MAX_VALUE_BYTES = 10 * 1024;

export function isValidPreferenceKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function isValidPreferenceValue(value: unknown): boolean {
  if (value === undefined) return false;
  const json = JSON.stringify(value);
  return json !== undefined && Buffer.byteLength(json, "utf8") <= MAX_VALUE_BYTES;
}

/** The stored value, or null when the user has not saved this preference. */
export async function getUserPreference(userId: string, key: string): Promise<unknown | null> {
  const row = await prisma.userPreference.findUnique({
    where: { userId_key: { userId, key } },
  });
  return row ? row.value : null;
}

export async function setUserPreference(userId: string, key: string, value: unknown): Promise<void> {
  const json = value as Prisma.InputJsonValue;
  await prisma.userPreference.upsert({
    where: { userId_key: { userId, key } },
    create: { userId, key, value: json },
    update: { value: json },
  });
}

export async function deleteUserPreference(userId: string, key: string): Promise<void> {
  await prisma.userPreference.deleteMany({ where: { userId, key } });
}
