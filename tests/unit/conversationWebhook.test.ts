import { afterEach, describe, expect, it, vi } from "vitest";
import { collections } from "../../shared/collections";
import type { DbSurface } from "../../server/handlers";
import {
  clientConversation,
  getConversationWebhook,
  moveLegacyWebhook,
  setConversationWebhook,
} from "../../server/conversationWebhook";
import { createChatReadGuard } from "../../server/readGuard";
import { fireMessageWebhooks } from "../../server/webhooks";
import { createChatHandlers } from "../../server/handlers";

// The engine hands back the row as stored; the handler must strip it.
vi.mock("ugly-app/conversation/engine", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    conversationLoad: vi.fn(async () => ({
      conversation: {
        _id: "legacy",
        title: "",
        webhookUrl: "https://app.example/hook",
        webhookSecret: "old-secret",
      },
      messages: [],
    })),
  };
});

/** In-memory db: "legacy" still carries its webhook on the row; "clean" has
 *  it in conversationWebhook. A is a member of both. */
function memDb() {
  const tables = new Map<unknown, Map<string, Record<string, unknown>>>([
    [
      collections.conversation,
      new Map([
        [
          "legacy",
          {
            _id: "legacy",
            type: "group",
            title: "",
            appId: "app1",
            webhookUrl: "https://app.example/hook",
            webhookSecret: "old-secret",
            created: new Date(0),
          },
        ],
        ["clean", { _id: "clean", type: "group", title: "", appId: "app1" }],
      ]),
    ],
    [
      collections.conversationUser,
      new Map([
        ["legacy:A", { role: "member" }],
        ["clean:A", { role: "member" }],
      ]),
    ],
    [
      collections.conversationWebhook,
      new Map([
        [
          "clean",
          {
            _id: "clean",
            url: "https://app.example/clean",
            secret: "clean-secret",
          },
        ],
      ]),
    ],
  ]);
  const db = {
    getDoc: async (c: unknown, id: string) => {
      const r = tables.get(c)?.get(id);
      return r ? { ...r } : null;
    },
    setDoc: async (c: unknown, doc: Record<string, unknown>) => {
      if (!tables.has(c)) tables.set(c, new Map());
      tables.get(c)!.set(doc._id as string, { ...doc });
      return true;
    },
    getDocs: async () => [],
  };
  return { db: db as unknown as DbSurface, tables };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("conversation webhook secrets stay on the server", () => {
  it("clientConversation drops the webhook URL and secret only", () => {
    const out = clientConversation({
      _id: "c",
      title: "t",
      appId: "a",
      webhookUrl: "u",
      webhookSecret: "s",
    });
    expect(out).toEqual({ _id: "c", title: "t", appId: "a" });
  });

  it("the guard refuses a member's read of a row that still carries a secret", async () => {
    const { db } = memDb();
    const guard = createChatReadGuard(() => db);
    expect(
      await guard({
        userId: "A",
        collection: "conversation",
        operation: "doc",
        id: "legacy",
      }),
    ).toBe(false);
    expect(
      await guard({
        userId: "A",
        collection: "conversation",
        operation: "docs",
        filter: { _id: "legacy" },
      }),
    ).toBe(false);
    expect(
      await guard({
        userId: "A",
        collection: "conversation",
        operation: "doc",
        id: "clean",
      }),
    ).toBe(true);
    expect(
      await guard({
        userId: "A",
        collection: "conversation",
        operation: "docs",
        filter: { _id: "clean" },
      }),
    ).toBe(true);
    expect(
      await guard({
        userId: "B",
        collection: "conversation",
        operation: "doc",
        id: "clean",
      }),
    ).toBe(false);
    for (const userId of [null, "A", "B"]) {
      expect(
        await guard({
          userId,
          collection: "conversationWebhook",
          operation: "doc",
          id: "clean",
        }),
      ).toBe(false);
      expect(
        await guard({
          userId,
          collection: "conversationWebhook",
          operation: "docs",
          filter: {},
        }),
      ).toBe(false);
    }
  });

  it("moveLegacyWebhook keeps the values server-side and clears the row, then the guard serves it", async () => {
    const { db, tables } = memDb();
    await moveLegacyWebhook(db, "legacy");
    const row = tables.get(collections.conversation)!.get("legacy")!;
    expect(row).not.toHaveProperty("webhookSecret");
    expect(row).not.toHaveProperty("webhookUrl");
    expect(row.appId).toBe("app1");
    expect(
      tables.get(collections.conversationWebhook)!.get("legacy"),
    ).toMatchObject({ url: "https://app.example/hook", secret: "old-secret" });
    const guard = createChatReadGuard(() => db);
    expect(
      await guard({
        userId: "A",
        collection: "conversation",
        operation: "doc",
        id: "legacy",
      }),
    ).toBe(true);
    // Idempotent on a clean row.
    await moveLegacyWebhook(db, "clean");
    expect(
      tables.get(collections.conversationWebhook)!.get("clean"),
    ).toMatchObject({ secret: "clean-secret" });
  });

  it("webhooks are signed with the server-side secret, legacy rows still work", async () => {
    const { db } = memDb();
    await setConversationWebhook(
      db,
      "new",
      "https://app.example/new",
      "new-secret",
    );
    expect(await getConversationWebhook(db, { _id: "new" })).toEqual({
      url: "https://app.example/new",
      secret: "new-secret",
    });
    expect(
      await getConversationWebhook(db, {
        _id: "x",
        webhookUrl: "https://l",
        webhookSecret: "s",
      }),
    ).toEqual({ url: "https://l", secret: "s" });
    expect(await getConversationWebhook(db, { _id: "x" })).toBeNull();

    const calls: { url: string; sig: string | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, sig: init.headers["X-Ugly-Chat-Signature"] });
        return new Response("ok");
      }),
    );
    await fireMessageWebhooks(db, "message.created", "clean", {
      userId: "A",
      text: "hi",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://app.example/clean");
    expect(calls[0]!.sig).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});

describe("conversationLoad", () => {
  it("never returns the webhook fields and moves a legacy row first", async () => {
    const { db, tables } = memDb();
    const h = createChatHandlers(() => db) as unknown as Record<
      string,
      (u: string, i: unknown) => Promise<unknown>
    >;
    const out = (await h.conversationLoad!("A", {
      conversationOrUserId: "legacy",
    })) as { conversation: Record<string, unknown> };
    expect(out.conversation._id).toBe("legacy");
    expect(out.conversation).not.toHaveProperty("webhookSecret");
    expect(out.conversation).not.toHaveProperty("webhookUrl");
    expect(
      tables.get(collections.conversation)!.get("legacy"),
    ).not.toHaveProperty("webhookSecret");
  });
});

describe("conversationPrepare", () => {
  it("denies stale links and prepares legacy rows only for members", async () => {
    const { db, tables } = memDb();
    const h = createChatHandlers(() => db) as unknown as Record<
      string,
      (u: string, i: unknown) => Promise<unknown>
    >;
    const prepare = (user: string, conversationId: string) =>
      h.conversationPrepare!(user, { conversationId });
    expect(await prepare("B", "legacy")).toEqual({ allowed: false });
    expect(await prepare("A", "missing")).toEqual({ allowed: false });
    expect(tables.get(collections.conversation)!.get("legacy")).toHaveProperty(
      "webhookSecret",
    );
    expect(await prepare("A", "legacy")).toEqual({ allowed: true });
    expect(
      tables.get(collections.conversation)!.get("legacy"),
    ).not.toHaveProperty("webhookSecret");
  });
});
