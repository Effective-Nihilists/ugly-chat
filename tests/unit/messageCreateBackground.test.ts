import { describe, it, expect, vi } from "vitest";
import { collections } from "../../shared/collections";
import type { DbSurface } from "../../server/handlers";

// A message's side effects (sidebar unread, push, bot replies, webhooks,
// link unfurls) must be handed to backgroundWait. A bare `void` promise is
// cancelled when a Workers fetch returns, and MCP sends from Ugly Studio and
// POST /api both run in a plain fetch.
const waited: Promise<unknown>[] = [];
vi.mock("ugly-app/server/adapter/workers", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    backgroundWait: (p: Promise<unknown>) => {
      waited.push(p);
    },
  };
});
vi.mock("ugly-app/conversation/engine", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    conversationMessageCreate: async (input: { conversationId: string }) => ({
      _id: `${input.conversationId}:m2`,
      conversationId: input.conversationId,
    }),
  };
});

// Each side effect resolves only when the test says so, like slow I/O.
const pending: Record<string, () => void> = {};
const slow = (name: string) => () =>
  new Promise<void>((resolve) => {
    pending[name] = resolve;
  });
vi.mock("../../server/listDenorm", () => ({
  bumpListForMessage: vi.fn(slow("list")),
  markRead: vi.fn(async () => {}),
}));
vi.mock("../../server/callNotify", () => ({
  notifyNewMessage: vi.fn(slow("push")),
  notifyIncomingCall: vi.fn(async () => {}),
}));
vi.mock("../../server/bots", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, triggerBotReplies: vi.fn(slow("bots")) };
});
vi.mock("../../server/webhooks", () => ({
  fireMessageWebhooks: vi.fn(slow("webhooks")),
}));
vi.mock("../../server/linkPreview", () => ({
  unfurlMessageLinks: vi.fn(slow("unfurl")),
}));

const { createChatHandlers } = await import("../../server/handlers");

function fakeDb(): DbSurface {
  const member = { conversationId: "c1", userId: "A", role: "owner" };
  return {
    getDoc: async (c: unknown, id: string) =>
      c === collections.conversationUser && id === "c1:A"
        ? member
        : c === collections.conversation && id === "c1"
          ? { _id: "c1" }
          : null,
    getDocs: async () => [],
    setDoc: async () => true,
  } as unknown as DbSurface;
}

describe("conversationMessageCreate side effects", () => {
  it("hands every post-send side effect to backgroundWait", async () => {
    const h = createChatHandlers(fakeDb) as unknown as Record<
      string,
      (u: string, i: unknown) => Promise<unknown>
    >;
    const msg = await h.conversationMessageCreate!("A", {
      conversationId: "c1",
      message: { text: "running late" },
    });
    expect(msg).toMatchObject({ _id: "c1:m2" });
    // The handler returned while all five are still running, and each one
    // is kept alive by backgroundWait.
    expect(Object.keys(pending).sort()).toEqual([
      "bots",
      "list",
      "push",
      "unfurl",
      "webhooks",
    ]);
    expect(waited).toHaveLength(5);
    let settled = 0;
    for (const p of waited) void p.then(() => settled++);
    for (const resolve of Object.values(pending)) resolve();
    await Promise.all(waited);
    expect(settled).toBe(5);
  });
});
