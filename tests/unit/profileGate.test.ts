import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DbSurface } from "../../server/handlers";

const userPublicBatch = vi.fn();
vi.mock("../../server/uglybot", () => ({
  uglyBotRequest: (op: string, input: { userIds: string[] }) =>
    userPublicBatch(op, input) as unknown,
}));

const { peopleSharingAConversation } = await import(
  "../../server/profileGate"
);
const { createChatReadGuard } = await import("../../server/readGuard");
const { resolveProfiles } = await import("../../server/profiles");
vi.mock("../../server/resolveEmail", async (orig) => ({
  ...(await orig<typeof import("../../server/resolveEmail")>()),
  resolveEmailToUser: async (email: string) => ({
    status: "found",
    userId: "u_secret",
    name: "Dana Secret",
    email,
  }),
}));
vi.mock("../../server/emailQuota", async (orig) => ({
  ...(await orig<typeof import("../../server/emailQuota")>()),
  takeEmailQuota: async () => undefined,
}));
const { createChatHandlers } = await import("../../server/handlers");

type Row = { conversationId: string; userId: string };

/** conversationUser rows with the `$in` filters the gate uses. */
function fakeDb(rows: Row[]): DbSurface {
  const match = (v: string, f: unknown): boolean =>
    f && typeof f === "object" && "$in" in f
      ? (f as { $in: string[] }).$in.includes(v)
      : v === f;
  return {
    getDocs: async (_c: unknown, filter: Record<string, unknown>) =>
      rows.filter(
        (r) =>
          (filter.userId === undefined || match(r.userId, filter.userId)) &&
          (filter.conversationId === undefined ||
            match(r.conversationId, filter.conversationId)),
      ),
    getDoc: async () => null,
  } as unknown as DbSurface;
}

const db = fakeDb([
  { conversationId: "g1", userId: "me" },
  { conversationId: "g1", userId: "friend" },
  { conversationId: "g2", userId: "stranger" },
  { conversationId: "g2", userId: "other" },
]);

describe("profile names in chat", () => {
  beforeEach(() => {
    userPublicBatch.mockReset().mockImplementation(
      async (_op: string, { userIds }: { userIds: string[] }) => ({
        profiles: userIds.map((id) => ({
          id,
          name: `Name of ${id}`,
          avatar: { image: { uri: "x" } },
        })),
      }),
    );
  });

  it("only the caller and people sharing a conversation are nameable", async () => {
    const allowed = await peopleSharingAConversation(db, "me", [
      "friend",
      "stranger",
      "nobody",
    ]);
    expect([...allowed].sort()).toEqual(["friend", "me"]);
  });

  it("a stranger's id is never sent to ugly.bot or answered with a name", async () => {
    const allowed = await peopleSharingAConversation(db, "me", [
      "friend",
      "stranger",
    ]);
    const out = await resolveProfiles(db, ["friend", "stranger"], (id) =>
      allowed.has(id),
    );
    expect(out.map((p) => p.id)).toEqual(["friend"]);
    expect(userPublicBatch).toHaveBeenCalledWith("userPublicBatch", {
      userIds: ["friend"],
    });
    expect(JSON.stringify(out)).not.toContain("Name of stranger");
  });

  it("generic store reads of userPublic only answer the caller's own row", async () => {
    const guard = createChatReadGuard(() => db);
    const read = (userId: string | null, id: string, operation = "doc") =>
      guard({
        userId,
        collection: "userPublic",
        operation: operation as "doc",
        id,
      });
    expect(await read("me", "me")).toBe(true);
    expect(await read("me", "stranger")).toBe(false);
    expect(await read(null, "stranger")).toBe(false);
    expect(await read("me", "me", "docs")).toBe(false);
    // Bot rows hold webhook secrets: served only through the bot* endpoints.
    expect(
      await guard({ userId: "me", collection: "bot", operation: "docs" }),
    ).toBe(false);
  });

  it("email lookups never hand the client an account id or name", async () => {
    const h = createChatHandlers(() => db);
    const call = h as unknown as Record<
      string,
      (u: string, i: unknown) => Promise<unknown>
    >;
    for (const name of ["emailLookup", "resolveEmail"]) {
      const out = JSON.stringify(await call[name]!("me", { email: "d@x.co" }));
      expect(out).toContain('"found"');
      expect(out).not.toContain("u_secret");
      expect(out).not.toContain("Dana Secret");
    }
  });
});
