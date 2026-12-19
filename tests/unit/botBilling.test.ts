import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { collections } from "../../shared/collections";

// The session token in scope: a web send has one, an MCP send has none.
let userToken: string | null = null;
vi.mock("ugly-app/server/adapter/workers", () => ({
  getUserToken: () => userToken,
}));
const created = vi.fn();
vi.mock("ugly-app/conversation/engine", () => ({
  conversationMessageCreate: (...args: unknown[]) => {
    created(...args);
    return Promise.resolve();
  },
}));
vi.mock("../../server/listDenorm", () => ({
  bumpListForMessage: () => Promise.resolve(),
}));

import {
  triggerBotReplies,
  uglyBotImageGen,
  uglyBotTextGen,
} from "../../server/bots";

interface Call {
  url: string;
  auth: string;
  body: Record<string, unknown>;
}
let calls: Call[] = [];

function stubFetch(response: unknown, status = 200) {
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    calls.push({
      url,
      auth: (init.headers as Record<string, string>).Authorization ?? "",
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return Promise.resolve(new Response(JSON.stringify(response), { status }));
  });
}

beforeEach(() => {
  calls = [];
  created.mockClear();
  userToken = null;
  process.env.UGLY_BOT_TOKEN = "app-token";
  delete process.env.UGLY_BOT_URL;
  delete process.env.UGLY_BOT_LOCAL;
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.UGLY_BOT_TOKEN;
});

describe("bot AI billing", () => {
  it("with no session token, bills the sender through /request chargeUserIds", async () => {
    stubFetch({ result: { message: { content: "hi there" } } });
    const out = await uglyBotTextGen(
      "gemini_2_5",
      [{ role: "user", content: "hi" }],
      100,
      "sender-1",
    );
    expect(out.text).toBe("hi there");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ugly.bot/request");
    expect(calls[0]?.auth).toBe("Bearer app-token");
    expect(calls[0]?.body).toMatchObject({
      op: "textGen",
      input: { model: "gemini_2_5", chargeUserIds: ["sender-1"] },
    });
  });

  it("never falls back to app billing when nobody can be billed", async () => {
    stubFetch({ message: { content: "free" } });
    await expect(
      uglyBotTextGen("m", [{ role: "user", content: "hi" }], 100, null),
    ).rejects.toThrow(/no user to bill/);
    expect(calls).toHaveLength(0);
  });

  it("with a session token, uses the user-billed endpoint", async () => {
    userToken = "user-jwt";
    stubFetch({ message: { content: "ok" } });
    await uglyBotTextGen("m", [{ role: "user", content: "hi" }], 100, "u1");
    expect(calls[0]?.url).toBe("https://ugly.bot/v1/ai/user-billed/text");
    expect(calls[0]?.auth).toBe("Bearer user-jwt");
    expect(calls[0]?.body.chargeUserIds).toBeUndefined();
  });

  it("an empty sender balance surfaces as a 402 payment error", async () => {
    stubFetch({ error: "Insufficient balance" }, 402);
    await expect(
      uglyBotTextGen("m", [{ role: "user", content: "hi" }], 100, "u1"),
    ).rejects.toMatchObject({ status: 402 });
  });

  it("image generation bills the sender too", async () => {
    stubFetch({ result: { base64: "AAA", mime: "image/png", costUsd: 0.02 } });
    const out = await uglyBotImageGen(
      "flux_1_dev",
      "a cat",
      "square",
      [],
      "u9",
    );
    expect(out.url).toBe("data:image/png;base64,AAA");
    expect(out.usage.costUsd).toBe(0.02);
    expect(calls[0]?.url).toBe("https://ugly.bot/request");
    expect(calls[0]?.body).toMatchObject({
      op: "imageGen",
      input: { prompt: "a cat", chargeUserIds: ["u9"] },
    });
  });

  it("a bot reply to an MCP send (no session token) bills the sender", async () => {
    stubFetch({ result: { message: { content: "reply" } } });
    const db = {
      async getDoc(collection: unknown, id: string) {
        if (collection === collections.conversation && id === "c1") {
          return { _id: "c1", type: "bot", bots: { "bot-x": {} } };
        }
        if (collection === collections.bot && id === "bot-x") {
          return { _id: "bot-x", name: "Helper", model: "m", instruction: "" };
        }
        return null;
      },
      async getDocs(collection: unknown) {
        if (collection !== collections.message) return [];
        return [
          {
            _id: "m1",
            conversationId: "c1",
            userId: "u1",
            text: "hey",
            created: 1,
          },
        ];
      },
    };
    await triggerBotReplies(
      db as never,
      { conversation: collections.conversation, message: collections.message },
      "c1",
      "u1",
    );
    const ai = calls.filter((c) => c.url.endsWith("/request"));
    expect(ai).toHaveLength(1);
    expect(ai[0]?.body).toMatchObject({ input: { chargeUserIds: ["u1"] } });
    expect(calls.some((c) => c.url.includes("/v1/ai/text"))).toBe(false);
  });
});
