import {
  defineMcpTool,
  McpToolError,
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
// wake the conversation's bots, as any message does (billed to the sender,
// see server/bots.ts).
//
// Results and errors (the fleet's MCP convention): "nothing found" is an empty
// list; a refusal the agent should explain is a `throw new McpToolError(text)`
// with a short, user-safe sentence, which reaches the agent as the tool's error
// text and is recorded as a failure. Any other throw reaches the agent only as
// "Tool failed", so expected refusals must never be plain Errors.

const NOT_A_MEMBER = "You are not a member of this conversation.";

/** requireMember, with the refusal made safe to show the agent. */
async function requireMemberOrRefuse(
  db: Pick<DbSurface, "getDoc">,
  conversationId: string,
  userId: string,
): Promise<void> {
  try {
    await requireMember(db, conversationId, userId);
  } catch {
    throw new McpToolError(NOT_A_MEMBER);
  }
}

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

/** Most members whose names `send_message` checks `to` against. */
const RECIPIENT_MEMBER_LIMIT = 200;

/** Case, accents, punctuation and spacing don't matter when matching `to`. */
export function normalizeName(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Who a message in this conversation reaches, as names a person would say:
 * the chat's titles (the caller's sidebar title and the conversation's own),
 * plus, in a one-to-one chat (a DM or a bot chat), the other member's name.
 * A group is named by its title only, so "to: Alex" can never stand for a
 * group Alex happens to be in.
 */
async function recipientNames(
  db: Pick<DbSurface, "getDoc" | "getDocs">,
  names: ChatMcpDeps["names"],
  conversationId: string,
  userId: string,
): Promise<{ titles: string[]; others: string[] }> {
  const [conv, mine, members] = await Promise.all([
    db.getDoc(collections.conversation, conversationId),
    db.getDocs(
      collections.userConversation,
      { userPrivateId: userId, conversationId },
      { limit: 1 },
    ),
    db.getDocs(
      collections.conversationUser,
      { conversationId },
      { limit: RECIPIENT_MEMBER_LIMIT },
    ),
  ]);
  const titles = [mine[0]?.title, (conv as { title?: unknown } | null)?.title]
    .filter((t): t is string => typeof t === "string" && t.trim() !== "")
    .map((t) => t.trim());
  const otherIds = [
    ...new Set(members.map((m) => m.userId).filter((id) => id !== userId)),
  ];
  const byId = await names(otherIds);
  const others = otherIds.map((id) => byId.get(id) ?? id);
  return { titles: [...new Set(titles)], others };
}

/** Does `to` name this conversation? See recipientNames. */
export function recipientMatches(
  to: string,
  r: { titles: string[]; others: string[] },
): boolean {
  const want = normalizeName(to);
  if (!want) return false;
  const same = (name: string) => normalizeName(name) === want;
  if (r.titles.some(same)) return true;
  if (r.others.length === 1) return same(r.others[0]!);
  // An untitled group: `to` must name every other member.
  if (r.titles.length === 0 && r.others.length > 1) {
    return r.others.every((n) => {
      const norm = normalizeName(n);
      return norm !== "" && ` ${want} `.includes(` ${norm} `);
    });
  }
  return false;
}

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
        await requireMemberOrRefuse(db, conversationId, userId);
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
        "Send a text message as the user to one of their chats. `to` is who receives it, exactly as list_conversations shows the chat's title, or the other person's (or bot's) name in a one-to-one chat; a `to` that does not match the chat is refused. Bots in the chat may reply.",
      // `to` first: it leads the confirmation the user hears.
      input: z.object({
        to: z.string().min(1).max(200),
        text: z.string().min(1).max(4000),
        conversationId: ConversationId,
      }),
      safety: "confirm",
      handler: async ({ to, conversationId, text }, { userId }) => {
        const db = getDb();
        const recipients = await recipientNames(
          db,
          names,
          conversationId,
          userId,
        );
        if (!recipientMatches(to, recipients)) {
          // Name the real recipients to members only (requireMember throws).
          await requireMemberOrRefuse(db, conversationId, userId);
          const real = [...recipients.titles];
          if (recipients.others.length === 1) real.push(recipients.others[0]!);
          throw new McpToolError(
            `Not sent: this chat is not "${to}". It reaches ${
              real.length ? real.map((n) => `"${n}"`).join(" or ") : "a group"
            }. Check it is the chat the user meant; if it is, send again with \`to\` set to that name, and the user will be asked again.`,
          );
        }
        // Refuses a conversation the user is not in (requireMember).
        let msg: { _id?: unknown } | null;
        try {
          msg = (await h.conversationMessageCreate(userId, {
            conversationId,
            message: { text, markdown: text },
          })) as { _id?: unknown } | null;
        } catch (err) {
          if (err instanceof Error && /member/i.test(err.message)) {
            throw new McpToolError(NOT_A_MEMBER);
          }
          throw err;
        }
        return {
          sent: true,
          conversationId,
          messageId: typeof msg?._id === "string" ? msg._id : null,
        };
      },
    }),
  ];
}
