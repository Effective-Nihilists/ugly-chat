import { describe, it, expect } from "vitest";
import {
  EMAILS_PER_USER_PER_DAY,
  EmailQuotaError,
  takeEmailQuota,
} from "../../server/emailQuota";
import type { DbSurface } from "../../server/handlers";

/** In-memory rows with the framework's insert-only / version-guarded writes. */
function fakeDb(): DbSurface {
  const rows = new Map<string, Record<string, unknown>>();
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    async getDoc(_c: unknown, id: string) {
      await tick();
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    async setDoc(
      _c: unknown,
      doc: Record<string, unknown>,
      opts?: { skipIfExists?: boolean; ifVersion?: number },
    ) {
      await tick();
      const id = doc._id as string;
      const cur = rows.get(id);
      if (opts?.skipIfExists && cur) return false;
      if (opts?.ifVersion !== undefined) {
        if (!cur || cur.version !== opts.ifVersion) return false;
        rows.set(id, { ...doc, version: opts.ifVersion + 1 });
        return true;
      }
      rows.set(id, { ...doc, version: 1 });
      return true;
    },
  } as unknown as DbSurface;
}

const NOW = Date.UTC(2026, 11, 18, 12);

describe("takeEmailQuota", () => {
  it("caps addresses per user per day, without spending on a refusal", async () => {
    const db = fakeDb();
    await takeEmailQuota(db, "u1", EMAILS_PER_USER_PER_DAY - 3, NOW);
    await expect(takeEmailQuota(db, "u1", 5, NOW)).rejects.toBeInstanceOf(
      EmailQuotaError,
    );
    // The refused batch spent nothing: three still fit.
    await takeEmailQuota(db, "u1", 3, NOW);
    await expect(takeEmailQuota(db, "u1", 1, NOW)).rejects.toBeInstanceOf(
      EmailQuotaError,
    );
    // Another user, and the next day, have their own budget.
    await takeEmailQuota(db, "u2", 1, NOW);
    await takeEmailQuota(db, "u1", 1, NOW + 24 * 3600 * 1000);
  });

  it("concurrent requests cannot overrun the cap", async () => {
    const db = fakeDb();
    const results = await Promise.allSettled(
      Array.from({ length: EMAILS_PER_USER_PER_DAY + 10 }, () =>
        takeEmailQuota(db, "u1", 1, NOW),
      ),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBeLessThanOrEqual(EMAILS_PER_USER_PER_DAY);
  });
});
