import { describe, it, expect, vi, beforeEach } from "vitest";
import { collections } from "../../shared/collections";
import type { DbSurface } from "../../server/handlers";

// Posting must not add the poster to a conversation: the engine does that for
// any conversation not in `mode: 'private'` (bot chats are "public" and have
// guessable `bc-<bot>-<user>` ids), and membership then unlocks the history.
const engineCreate = vi.fn(async (input: { conversationId: string }) => ({
  _id: `${input.conversationId}:m2`,
  conversationId: input.conversationId,
}));
const engineEdit = vi.fn(async () => ({ ok: true }));
vi.mock("ugly-app/conversation/engine", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    conversationMessageCreate: engineCreate,
    conversationMessageEdit: engineEdit,
  };
});

const { createChatHandlers } = await import("../../server/handlers");

/** A's bot chat "bc-bot1-A" (public mode, as the client creates it); B is in nothing. */
function fakeDb(): DbSurface {
  const docs = new Map<unknown, Map<string, Record<string, unknown>>>([
    [
      collections.conversation,
      new Map([
        ["bc-bot1-A", { _id: "bc-bot1-A", type: "bot", mode: "public" }],
        ["legacy", { _id: "legacy" }],
        ["demo-room", { _id: "demo-room", mode: "public" }],
      ]),
    ],
    [
      collections.conversationUser,
      new Map([
        [
          "bc-bot1-A:A",
          { conversationId: "bc-bot1-A", userId: "A", role: "owner" },
        ],
        ["legacy:A", { conversationId: "legacy", userId: "A", role: "owner" }],
      ]),
    ],
    [
      collections.message,
      new Map([
        [
          "bc-bot1-A:m1",
          { conversationId: "bc-bot1-A", userId: "A", text: "hi" },
        ],
        ["legacy:m1", { conversationId: "legacy", userId: "B", text: "old" }],
      ]),
    ],
  ]);
  return {
    getDoc: async (c: unknown, id: string) => docs.get(c)?.get(id) ?? null,
    getDocs: async () => [],
    setDoc: async () => true,
  } as unknown as DbSurface;
}

const h = createChatHandlers(fakeDb) as unknown as Record<
  string,
  (u: string, i: unknown) => Promise<unknown>
>;
const post = (u: string, conversationId: string) =>
  h.conversationMessageCreate!(u, { conversationId, message: { text: "x" } });

beforeEach(() => {
  engineCreate.mockClear();
  engineEdit.mockClear();
});

describe("conversationMessageCreate requires membership", () => {
  it("an outsider cannot post into someone's public-mode bot chat", async () => {
    await expect(post("B", "bc-bot1-A")).rejects.toThrow(/member/);
    expect(engineCreate).not.toHaveBeenCalled();
  });

  it("an outsider cannot post into a conversation with no mode set", async () => {
    await expect(post("B", "legacy")).rejects.toThrow(/member/);
    await expect(post("B", "no-such-conversation")).rejects.toThrow(/member/);
    expect(engineCreate).not.toHaveBeenCalled();
  });

  it("a member posts as before", async () => {
    await expect(post("A", "bc-bot1-A")).resolves.toBeDefined();
    expect(engineCreate).toHaveBeenCalledTimes(1);
  });

  it("the Demo Room still takes a first post from anyone", async () => {
    await expect(post("B", "demo-room")).resolves.toBeDefined();
    expect(engineCreate).toHaveBeenCalledTimes(1);
  });
});

describe("conversationMessageEdit requires membership", () => {
  it("a removed member cannot edit their old message", async () => {
    await expect(
      h.conversationMessageEdit!("B", {
        conversationId: "legacy",
        messageId: "m1",
        markdown: "changed",
      }),
    ).rejects.toThrow(/member/);
    expect(engineEdit).not.toHaveBeenCalled();
  });
});
