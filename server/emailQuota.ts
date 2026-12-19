import { dbDefaults } from "ugly-app/shared";
import { collections } from "../shared/collections";
import type { DbSurface } from "./handlers";

/**
 * Addresses one user may add by email per UTC day, across every flow (new
 * chat, group, settings, the lookup). Each one is an ugly.bot lookup (the app
 * shares one daily budget for all its users) and usually an email to that
 * address, so one person must not be able to spend the budget or spam from
 * ugly.chat. Stored in the DB (one row per user per day), never in memory:
 * Workers run many isolates.
 */
export const EMAILS_PER_USER_PER_DAY = 40;

const CAS_ATTEMPTS = 8;

export class EmailQuotaError extends Error {
  constructor() {
    super("You've added a lot of people by email today. Try again tomorrow.");
    this.name = "EmailQuotaError";
  }
}

/**
 * Spend `n` of `userId`'s daily email budget, or throw `EmailQuotaError`
 * without spending any. Atomic: insert-only create, version-guarded update,
 * re-read on a lost race.
 */
export async function takeEmailQuota(
  db: DbSurface,
  userId: string,
  n: number,
  now = Date.now(),
): Promise<void> {
  if (n <= 0) return;
  const day = new Date(now).toISOString().slice(0, 10);
  const id = `${userId}:${day}`;
  for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
    const row = await db.getDoc(collections.emailQuota, id);
    const used = row?.count ?? 0;
    if (used + n > EMAILS_PER_USER_PER_DAY) throw new EmailQuotaError();
    const ok = row
      ? await db.setDoc(
          collections.emailQuota,
          { ...row, count: used + n },
          { ifVersion: row.version },
        )
      : await db.setDoc(
          collections.emailQuota,
          { _id: id, ...dbDefaults(), userId, day, count: n },
          { skipIfExists: true },
        );
    if (ok) return;
  }
  throw new Error("Couldn't add people by email right now. Please try again.");
}
