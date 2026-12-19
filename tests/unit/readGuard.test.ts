import { describe, it, expect, vi } from "vitest";
import { collections } from "../../shared/collections";
import type { DbSurface } from "../../server/handlers";

vi.mock("ugly-app/conversation/engine", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  const ok = vi.fn(async () => ({ ok: true }));
  return {
    ...actual,
    conversationCreate: ok,
    conversationLoad: ok,
    conversationUserAdd: ok,
    conversationMessageReact: ok,
    conversationSetTyping: ok,
  };
});

const { createChatReadGuard, mayCreateConversationId } = await import(
  "../../server/readGuard"
);
const { createChatHandlers } = await import("../../server/handlers");

/** A's private group "g1" with one message; B is in no conversation. */
function fakeDb(): DbSurface {
  const docs = new Map<unknown, Map<string, Record<string, unknown>>>([
    [collections.conversation, new Map([["g1", { _id: "g1", type: "group", mode: "private" }], ["demo-room", { _id: "demo-room", mode: "public" }]])],
    [collections.conversationUser, new Map([["g1:A", { conversationId: "g1", userId: "A", role: "owner" }], ["g1:V", { conversationId: "g1", userId: "V", role: "viewer" }]])],
    [collections.message, new Map([["g1:m1", { conversationId: "g1", text: "secret" }]])],
  ]);
  return {
    getDoc: async (c: unknown, id: string) => docs.get(c)?.get(id) ?? null,
    getDocs: async () => [],
    setDoc: async () => true,
  } as unknown as DbSurface;
}

describe("generic reads are limited to members", () => {
  const guard = createChatReadGuard(fakeDb);
  const read = (userId: string | null, collection: string, rest: object) =>
    guard({ userId, collection, operation: "docs", ...rest });

  it("messages: only a member of the filtered conversation", async () => {
    expect(await read("A", "message", { filter: { conversationId: "g1" } })).toBe(true);
    expect(await read("B", "message", { filter: { conversationId: "g1" } })).toBe(false);
    expect(await read("B", "message", { filter: {} })).toBe(false);
    expect(await read("B", "message", { filter: { conversationId: { $ne: "x" } } })).toBe(false);
    expect(await read("A", "message", { operation: "doc", id: "g1:m1" })).toBe(true);
    expect(await read("B", "message", { operation: "doc", id: "g1:m1" })).toBe(false);
    expect(await read("A", "message", { operation: "query", query: [] })).toBe(false);
    expect(await read(null, "message", { filter: { conversationId: "g1" } })).toBe(false);
  });

  it("membership: your own rows, or a conversation you are in", async () => {
    expect(await read("B", "conversationUser", { filter: { userId: "B" } })).toBe(true);
    expect(await read("B", "conversationUser", { filter: { userId: "A" } })).toBe(false);
    expect(await read("B", "conversationUser", { filter: { conversationId: "g1" } })).toBe(false);
    expect(await read("A", "conversationUser", { filter: { conversationId: "g1" } })).toBe(true);
    expect(await read("B", "userConversation", { filter: { userPrivateId: "A" } })).toBe(false);
    expect(await read("B", "userConversation", { filter: { userPrivateId: "B" } })).toBe(true);
  });

  it("conversation docs: members, unused ids and the open room", async () => {
    const doc = (u: string, id: string) =>
      guard({ userId: u, collection: "conversation", operation: "doc", id });
    expect(await doc("A", "g1")).toBe(true);
    expect(await doc("B", "g1")).toBe(false);
    expect(await doc("B", "not-yet-created")).toBe(true);
    expect(await doc("B", "demo-room")).toBe(true);
  });

  it("server-only collections are never served", async () => {
    for (const c of [
      "chatFileFragment",
      "collabDoc",
      "emailQuota",
      "todo",
      "authIdentity",
      "authEmailCode",
      "authMagicLink",
      "emailSuppression",
      "debugLogSession",
    ])
      expect(await read("A", c, { filter: { conversationId: "g1" } })).toBe(false);
  });
});

describe("handlers refuse non-members", () => {
  const h = createChatHandlers(fakeDb) as unknown as Record<
    string,
    (u: string, i: unknown) => Promise<unknown>
  >;
  const call = (name: string, u: string, input: unknown) => h[name]!(u, input);

  it("an outsider cannot add themselves or anyone to a private group", async () => {
    await expect(call("conversationJoin", "B", { conversationId: "g1" })).rejects.toThrow();
    await expect(call("conversationMemberAdd", "B", { conversationId: "g1", userId: "B" })).rejects.toThrow();
    await expect(call("conversationMemberAdd", "V", { conversationId: "g1", userId: "B" })).rejects.toThrow();
    await expect(call("conversationMemberAdd", "A", { conversationId: "g1", userId: "B" })).resolves.toBeDefined();
    await expect(call("conversationJoin", "B", { conversationId: "demo-room" })).resolves.toBeDefined();
  });

  it("an outsider cannot open, react in, or type in a private group", async () => {
    await expect(call("conversationLoad", "B", { conversationOrUserId: "g1" })).rejects.toThrow();
    await expect(call("conversationLoad", "A", { conversationOrUserId: "g1" })).resolves.toBeDefined();
    await expect(call("conversationMessageReact", "B", { conversationId: "g1", messageId: "m1", reaction: "x" })).rejects.toThrow();
    await expect(call("conversationSetTyping", "B", { conversationId: "g1", start: 1 })).rejects.toThrow();
    await expect(call("conversationVideoJoin", "B", { conversationId: "g1" })).rejects.toThrow();
  });

  it("an existing or a direct-chat id cannot be claimed by create", async () => {
    await expect(call("conversationCreate", "B", { id: "g1", ownerIds: ["B"] })).rejects.toThrow();
    await expect(call("conversationCreate", "B", { id: "dm-A+C" })).rejects.toThrow();
    expect(mayCreateConversationId("bc-bot1-B", "B")).toBe(true);
    expect(mayCreateConversationId("bc-bot1-A", "B")).toBe(false);
  });
});

describe("bots never reach a client with their webhook secret", () => {
  const bot = {
    _id: "bot-1",
    ownerId: "A",
    name: "Helper",
    appId: "app1",
    webhookUrl: "https://app.example/hook",
    webhookSecret: "s3cret",
  };
  function botDb(): DbSurface {
    return {
      getDoc: async (c: unknown, id: string) =>
        c === collections.bot && id === bot._id ? { ...bot } : null,
      getDocs: async (c: unknown, f: Record<string, unknown>) =>
        c === collections.bot && f.ownerId === bot.ownerId ? [{ ...bot }] : [],
      setDoc: async () => true,
    } as unknown as DbSurface;
  }
  const guard = createChatReadGuard(botDb);
  const h = createChatHandlers(botDb) as unknown as Record<
    string,
    (u: string, i: unknown) => Promise<unknown>
  >;

  it("the generic routes refuse every bot read, even the owner's", async () => {
    for (const userId of [null, "A", "B"]) {
      expect(await guard({ userId, collection: "bot", operation: "docs", filter: {} })).toBe(false);
      expect(await guard({ userId, collection: "bot", operation: "docs", filter: { ownerId: "A" } })).toBe(false);
      expect(await guard({ userId, collection: "bot", operation: "doc", id: "bot-1" })).toBe(false);
      expect(await guard({ userId, collection: "bot", operation: "query", query: [] })).toBe(false);
    }
  });

  it("the bot is not public", () => {
    expect(collections.bot.meta.public).toBe(false);
  });

  it("botGet and botListMine strip the secret and URL but keep the rest", async () => {
    const got = (await h.botGet!("B", { botId: "bot-1" })) as Record<string, unknown>;
    expect(got).toMatchObject({ _id: "bot-1", name: "Helper", ownerId: "A" });
    expect(got).not.toHaveProperty("webhookSecret");
    expect(got).not.toHaveProperty("webhookUrl");
    expect(await h.botGet!("B", { botId: "missing" })).toBeNull();
    const mine = (await h.botListMine!("A", {})) as { bots: Record<string, unknown>[] };
    expect(mine.bots).toHaveLength(1);
    expect(mine.bots[0]).toMatchObject({ _id: "bot-1", name: "Helper" });
    expect(mine.bots[0]).not.toHaveProperty("webhookSecret");
    expect(mine.bots[0]).not.toHaveProperty("webhookUrl");
  });
});
