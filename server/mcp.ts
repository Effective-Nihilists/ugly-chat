import {
  defineMcpTool,
  type McpToolDef,
} from "ugly-app/server/adapter/workers";
import type { RequestHandlers } from "ugly-app";
import { z } from "ugly-app/shared";
import type { requests } from "../shared/api";
import { collections, type Message } from "../shared/collections";
import type { DbSurface } from "./handlers";
import { requireMember } from "./readGuard";

// The user's conversations over remote MCP (`mountMcp`), for Ugly Studio's
// voice agent. Each tool runs as the calling user and enforces the same
// membership the requests do: the list and search are built from the user's
// own rows, reading requires a conversationUser row (requireMember, the check
// the read guard makes for messages), and sending goes through
// conversationMessageCreate, which refuses non-members. Outputs are built
// field by field, so no server-only field (webhookSecret, webhookUrl,
// telemetry, ...) can ride along. No tool calls an LLM; a sent message may
// wake the conversation's bots, as any message does.

type ChatHandlers = RequestHandlers<typeof requests>;

export interface ChatMcpDeps {
  handlers: Pick<
    ChatHandlers,
    | "conversationListMine"
    | "conversationMessageSearch"
    | "conversationMessageCreate"
  >;
  getDb: () => Pick<DbSurface, "getDoc" | "getDocs">;
  /** Display names by user id (people and bots). */
  names: (ids: string[]) => Promise<Map<string, string>>;
}

/** Most conversations `list_conversations` returns. */
export const MCP_LIST_LIMIT = 30;
/** Messages `read_conversation` returns when no limit is given. */
export const MCP_READ_DEFAULT = 20;
/** Most messages `read_conversation` or `search_messages` returns. */
export const MCP_READ_MAX = 100;
export const MCP_SEARCH_LIMIT = 20;

const ConversationId = z.string().min(1).max(200);

function iso(v: unknown): string | null {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "number" || typeof v === "string") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

const readable = (m: Message): boolean =>
  m.deleted !== true && m.visibility !== "hidden";

/** Messages as the agent sees them: who, what, when. Nothing else. */
async function present(
  msgs: (Message & { _id: string })[],
  names: ChatMcpDeps["names"],
) {
  const byId = await names([...new Set(msgs.map((m) => m.userId))]);
  return msgs.map((m) => ({
    messageId: m._id,
    from: byId.get(m.userId) ?? m.userId,
    fromId: m.userId,
    text: m.text ?? m.markdown ?? "",
    created: iso(m.created),
  }));
}

export function chatMcpTools(deps: ChatMcpDeps): McpToolDef[] {
  const { handlers: h, getDb, names } = deps;
  return [
    defineMcpTool({
      name: "list_conversations",
      description: `The user's chats, pinned first then most recent (at most ${MCP_LIST_LIMIT}): title, last-message preview and unread count.`,
      input: z.object({}),
      safety: "safe",
      handler: async (_input, { userId }) => {
        const { conversations } = await h.conversationListMine(userId, {});
        return conversations.slice(0, MCP_LIST_LIMIT).map((c) => ({
          conversationId: c.conversationId,
          title: c.title,
          preview: c.preview,
          unread: c.unread,
        }));
      },
    }),
    defineMcpTool({
      name: "read_conversation",
      description: `The latest messages in one of the user's chats, oldest first (default ${MCP_READ_DEFAULT}, at most ${MCP_READ_MAX}).`,
      input: z.object({
        conversationId: ConversationId,
        limit: z.number().int().min(1).max(MCP_READ_MAX).optional(),
      }),
      safety: "safe",
      handler: async ({ conversationId, limit }, { userId }) => {
        const db = getDb();
        await requireMember(db, conversationId, userId);
        const latest = await db.getDocs(
          collections.message,
          { conversationId },
          // Over-fetch a little so deleted rows don't shorten the page.
          {
            sort: { created: -1 },
            limit: (limit ?? MCP_READ_DEFAULT) + 20,
          },
        );
        const msgs = latest
          .filter(readable)
          .slice(0, limit ?? MCP_READ_DEFAULT)
          .reverse();
        return { conversationId, messages: await present(msgs, names) };
      },
    }),
    defineMcpTool({
      name: "search_messages",
      description: `Messages containing some text, across the user's recent chats (at most ${MCP_SEARCH_LIMIT}). Pass a hit's conversationId to read_conversation for context.`,
      input: z.object({ query: z.string().min(1).max(200) }),
      safety: "safe",
      handler: async ({ query }, { userId }) => {
        const { items } = await h.conversationMessageSearch(userId, {
          search: query,
          limit: MCP_SEARCH_LIMIT,
        });
        const msgs = (items as (Message & { _id: string })[]).filter(readable);
        const shown = await present(msgs, names);
        return {
          messages: shown.map((m, i) => ({
            conversationId: msgs[i]!.conversationId,
            ...m,
          })),
        };
      },
    }),
    defineMcpTool({
      name: "send_message",
      description:
        "Send a text message as the user to one of their chats. Bots in the chat may reply.",
      input: z.object({
        conversationId: ConversationId,
        text: z.string().min(1).max(4000),
      }),
      safety: "confirm",
      handler: async ({ conversationId, text }, { userId }) => {
        // Refuses a conversation the user is not in (requireMember).
        const msg = (await h.conversationMessageCreate(userId, {
          conversationId,
          message: { text, markdown: text },
        })) as { _id?: unknown } | null;
        return {
          conversationId,
          messageId: typeof msg?._id === "string" ? msg._id : null,
        };
      },
    }),
  ];
}
