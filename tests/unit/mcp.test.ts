import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  McpToolError,
  mountMcp,
  type McpToolDef,
} from "ugly-app/server/adapter/workers";
import { collections } from "../../shared/collections";
import type { DbSurface } from "../../server/handlers";

// The tools wrap the real request handlers over an in-memory db; only the
// conversation engine (which needs the framework's live db) is faked, as in
// messageCreateMembership.test.ts.
const SECRET = "whsec-do-not-leak";
const engineCreate = vi.fn(
  async (input: { conversationId: string }, userId: string) => ({
    _id: `${input.conversationId}:new`,
    conversationId: input.conversationId,
    userId,
    // A stray server-only field on the engine's answer must not reach the agent.
    webhookSecret: SECRET,
  }),
);
vi.mock("ugly-app/conversation/engine", async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return { ...actual, conversationMessageCreate: engineCreate };
});

const { createChatHandlers } = await import("../../server/handlers");
const { chatMcpTools, MCP_LIST_LIMIT, MCP_READ_DEFAULT } =
  await import("../../server/mcp");

type Row = Record<string, unknown>;

/** A tiny TypedDB: equality filters, `$ne`, sort by one field, limit. */
function memoryDb() {
  const tables = new Map<unknown, Map<string, Row>>();
  const table = (c: unknown) => {
    let t = tables.get(c);
    if (!t) tables.set(c, (t = new Map()));
    return t;
  };
  const matches = (row: Row, filter: Row = {}) =>
    Object.entries(filter).every(([k, v]) =>
      v && typeof v === "object" && "$ne" in v
        ? row[k] !== (v as { $ne: unknown }).$ne
        : row[k] === v,
    );
  const db = {
    getDoc: async (c: unknown, id: string) => table(c).get(id) ?? null,
    getDocs: async (
      c: unknown,
      filter?: Row,
      opts?: { sort?: Record<string, number>; limit?: number },
    ) => {
      let rows = [...table(c).values()].filter((r) => matches(r, filter));
      const [key, dir] = Object.entries(opts?.sort ?? {})[0] ?? [];
      if (key)
        rows = rows.sort(
          (a, b) => ((a[key] as number) - (b[key] as number)) * (dir ?? 1),
        );
      return opts?.limit ? rows.slice(0, opts.limit) : rows;
    },
    getByIds: async (c: unknown, ids: string[]) =>
      ids.map((id) => table(c).get(id) ?? null),
    setDoc: async () => true,
    setDocFields: async () => ({}),
    deleteDoc: async () => {},
  };
  return { db: db as unknown as DbSurface, table };
}

function setup() {
  const { db, table } = memoryDb();
  const getDb = () => db;
  const tools = chatMcpTools({
    handlers: createChatHandlers(getDb),
    getDb,
    names: async (ids) => new Map(ids.map((id) => [id, `Name of ${id}`])),
  });

  const addConversation = (id: string, members: string[], extra: Row = {}) => {
    table(collections.conversation).set(id, { _id: id, title: id, ...extra });
    for (const userId of members) {
      table(collections.conversationUser).set(`${id}:${userId}`, {
        _id: `${id}:${userId}`,
        conversationId: id,
        userId,
        role: "member",
      });
      table(collections.userConversation).set(`${userId}:${id}`, {
        _id: `${userId}:${id}`,
        userPrivateId: userId,
        conversationId: id,
        title: `Title ${id}`,
        type: "group",
        notificationText: `last in ${id}`,
        notificationCount: 2,
        visibility: "visible",
        updated: new Date(1000),
        ...extra,
      });
    }
  };
  const addMessage = (
    conversationId: string,
    n: number,
    userId: string,
    text: string,
    extra: Row = {},
  ) =>
    table(collections.message).set(`${conversationId}:m${n}`, {
      _id: `${conversationId}:m${n}`,
      conversationId,
      userId,
      text,
      markdown: text,
      created: n,
      ...extra,
    });

  const call = (name: string, input: unknown, userId = "alice") => {
    const tool = tools.find((t) => t.name === name) as McpToolDef | undefined;
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler(tool.input.parse(input), { userId });
  };
  return { tools, table, addConversation, addMessage, call };
}

/** Speak MCP to the tools through the real `mountMcp`, as Studio does. */
function mounted(tools: McpToolDef[]) {
  let post: ((c: { req: { raw: Request } }) => Promise<Response>) | undefined;
  mountMcp(
    {
      setRawRoutes: (register) =>
        register(
          {
            get: () => {},
            delete: () => {},
            post: (_path: string, h: typeof post) => (post = h),
          },
          { verifyToken: async (token: string) => token },
        ),
    },
    { name: "chat", title: "Ugly Chat", tools },
  );
  return async (method: string, params: unknown, userId = "alice") => {
    const res = await post!({
      req: {
        raw: new Request("https://ugly.chat/mcp", {
          method: "POST",
          headers: {
            "authorization": `Bearer ${userId}`,
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
      },
    });
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
}

beforeEach(() => {
  engineCreate.mockClear();
});

describe("Chat MCP tools", () => {
  it("lists three safe tools and one that asks first", () => {
    expect(setup().tools.map((t) => [t.name, t.safety])).toEqual([
      ["list_conversations", "safe"],
      ["read_conversation", "safe"],
      ["search_messages", "safe"],
      ["send_message", "confirm"],
    ]);
  });

  it("send_message is annotated destructive", async () => {
    const rpc = mounted(setup().tools);
    const { tools } = (await rpc("tools/list", {})) as {
      tools: { name: string; annotations: { destructiveHint: boolean } }[];
    };
    expect(
      Object.fromEntries(
        tools.map((t) => [t.name, t.annotations.destructiveHint]),
      ),
    ).toEqual({
      list_conversations: false,
      read_conversation: false,
      search_messages: false,
      send_message: true,
    });
  });

  it("list caps at 30", async () => {
    const s = setup();
    for (let i = 0; i < 40; i++) s.addConversation(`g${i}`, ["alice"]);
    s.addConversation("theirs", ["bob"]);
    const out = (await s.call("list_conversations", {})) as Row[];
    expect(MCP_LIST_LIMIT).toBe(30);
    expect(out).toHaveLength(30);
    expect(out[0]).toEqual({
      conversationId: expect.stringMatching(/^g\d+$/),
      title: expect.stringMatching(/^Title g\d+$/),
      preview: expect.stringMatching(/^last in g\d+$/),
      unread: 2,
    });
    expect(out.some((c) => c.conversationId === "theirs")).toBe(false);
  });

  it("read_conversation returns the last 20 messages, oldest first", async () => {
    const s = setup();
    s.addConversation("c1", ["alice", "bob"]);
    for (let n = 1; n <= 25; n++) s.addMessage("c1", n, "bob", `hello ${n}`);
    s.addMessage("c1", 26, "bob", "gone", { deleted: true });
    const out = (await s.call("read_conversation", {
      conversationId: "c1",
    })) as { messages: Row[] };
    expect(MCP_READ_DEFAULT).toBe(20);
    expect(out.messages.map((m) => m.text)).toEqual(
      Array.from({ length: 20 }, (_, i) => `hello ${i + 6}`),
    );
    expect(out.messages[0]).toEqual({
      messageId: "c1:m6",
      from: "Name of bob",
      fromId: "bob",
      text: "hello 6",
      created: new Date(6).toISOString(),
    });
    const three = (await s.call("read_conversation", {
      conversationId: "c1",
      limit: 3,
    })) as { messages: Row[] };
    expect(three.messages.map((m) => m.text)).toEqual([
      "hello 23",
      "hello 24",
      "hello 25",
    ]);
  });

  it("read_conversation refuses a conversation the user is not in", async () => {
    const s = setup();
    s.addConversation("c1", ["bob"]);
    s.addMessage("c1", 1, "bob", "private");
    await expect(
      s.call("read_conversation", { conversationId: "c1" }),
    ).rejects.toThrow(/not a member/i);
  });

  it("search_messages finds text only in the user's conversations", async () => {
    const s = setup();
    s.addConversation("mine", ["alice", "bob"]);
    s.addConversation("theirs", ["bob"]);
    s.addMessage("mine", 1, "bob", "Lunch at noon?");
    s.addMessage("mine", 2, "alice", "sure");
    s.addMessage("theirs", 1, "bob", "lunch is secret");
    expect(await s.call("search_messages", { query: "lunch" })).toEqual({
      messages: [
        {
          conversationId: "mine",
          messageId: "mine:m1",
          from: "Name of bob",
          fromId: "bob",
          text: "Lunch at noon?",
          created: new Date(1).toISOString(),
        },
      ],
    });
  });

  it("send_message posts as the user", async () => {
    const s = setup();
    s.addConversation("c1", ["alice", "bob"]);
    expect(
      await s.call("send_message", {
        to: "Name of bob",
        conversationId: "c1",
        text: "on my way",
      }),
    ).toEqual({ sent: true, conversationId: "c1", messageId: "c1:new" });
    expect(engineCreate).toHaveBeenCalledWith(
      {
        conversationId: "c1",
        message: { text: "on my way", markdown: "on my way" },
      },
      "alice",
    );
  });

  it("send_message to a conversation the user is not in returns an error", async () => {
    const s = setup();
    s.addConversation("c1", ["bob"]);
    await expect(
      s.call("send_message", {
        to: "Title c1",
        conversationId: "c1",
        text: "let me in",
      }),
    ).rejects.toThrow(/not a member/i);
    // Over MCP the refusal is an isError tool result, not a success.
    const rpc = mounted(s.tools);
    const result = await rpc("tools/call", {
      name: "send_message",
      arguments: { to: "Title c1", conversationId: "c1", text: "let me in" },
    });
    expect(result.isError).toBe(true);
    expect(engineCreate).not.toHaveBeenCalled();
  });

  it("send_message puts the recipient first and requires it", async () => {
    const s = setup();
    const send = s.tools.find((t) => t.name === "send_message")!;
    const shape = Object.keys(
      (send.input as unknown as { shape: Record<string, unknown> }).shape,
    );
    expect(shape[0]).toBe("to");
    expect(
      send.input.safeParse({ conversationId: "c1", text: "hi" }).success,
    ).toBe(false);
  });

  it("send_message accepts the chat's title in any case and spacing", async () => {
    const s = setup();
    s.addConversation("g1", ["alice", "bob", "carol"]);
    expect(
      await s.call("send_message", {
        to: "  title   G1 ",
        conversationId: "g1",
        text: "hi all",
      }),
    ).toMatchObject({ sent: true });
  });

  it("send_message refuses a recipient that is not this chat, and sends nothing", async () => {
    const s = setup();
    s.addConversation("c1", ["alice", "bob"]);
    const err = await s
      .call("send_message", {
        to: "Alex Smith",
        conversationId: "c1",
        text: "running late",
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(McpToolError);
    expect((err as Error).message).toMatch(/Not sent/);
    expect((err as Error).message).toContain('"Name of bob"');
    expect(engineCreate).not.toHaveBeenCalled();
  });

  it("send_message will not name a group by one of its members", async () => {
    const s = setup();
    s.addConversation("g1", ["alice", "bob", "carol"]);
    await expect(
      s.call("send_message", {
        to: "Name of bob",
        conversationId: "g1",
        text: "hi",
      }),
    ).rejects.toBeInstanceOf(McpToolError);
    expect(engineCreate).not.toHaveBeenCalled();
  });

  it("a mismatch in someone else's chat reveals no names", async () => {
    const s = setup();
    s.addConversation("c1", ["bob", "carol"]);
    await expect(
      s.call("send_message", { to: "x", conversationId: "c1", text: "hi" }),
    ).rejects.toThrow(/not a member/i);
  });

  it("never returns a webhook secret or other server-only field", async () => {
    const s = setup();
    const leak = { webhookSecret: SECRET, webhookUrl: "https://hook.test" };
    s.addConversation("c1", ["alice"], leak);
    s.addMessage("c1", 1, "alice", "secret plans", {
      ...leak,
      telemetry: { model: SECRET },
    });
    s.table(collections.conversationWebhook).set("c1", {
      _id: "c1",
      ...leak,
    });
    const outputs = [
      await s.call("list_conversations", {}),
      await s.call("read_conversation", { conversationId: "c1" }),
      await s.call("search_messages", { query: "secret" }),
      await s.call("send_message", {
        to: "Title c1",
        conversationId: "c1",
        text: "hi",
      }),
    ];
    const text = JSON.stringify(outputs);
    expect(text).toContain("secret plans");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("hook.test");
    expect(text).not.toMatch(/webhook|telemetry/i);
  });
});
