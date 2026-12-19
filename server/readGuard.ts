/**
 * Who may read what through the framework's generic data routes.
 *
 * The framework serves `storeGetDoc` / `storeGetDocs` / `storeGetQuery`
 * (HTTP and socket) and live `trackDoc` / `trackDocs` subscriptions for every
 * collection. Without an app read guard those only check that the caller is
 * signed in, so any account could read any conversation's messages, members
 * and settings by id or filter. This guard limits every conversation-scoped
 * collection to the conversation's members.
 *
 * Rules (a read that does not fit a rule is refused):
 * - conversation: a member, or a conversation that does not exist yet (the
 *   client checks before creating), or the shared Demo Room; never a row
 *   that still carries a webhook secret (server/conversationWebhook.ts).
 * - message, messageReaction: a filter on one `conversationId` (or a doc id
 *   `<conversationId>:<messageId>`) the caller is a member of.
 * - conversationUser: the caller's own rows (`userId`), or one conversation's
 *   rows for a member.
 * - userConversation: the caller's own rows only.
 * - userPublic: the caller's own row only (it resolves any account's name
 *   through chat's platform token).
 * - bot: never. Rows carry `webhookSecret`, the key that signs the events
 *   ugly.chat posts to a bot's app, so clients read bots only through the
 *   botGet / botListMine / botListFeatured endpoints, which strip it
 *   (`clientBot`).
 * - Everything else (chatFileFragment, collabDoc, emailQuota, todo and the
 *   framework's built-ins such as authIdentity and authEmailCode): never
 *   through these routes; server code reads them directly.
 */
import { collections } from "../shared/collections";
import { hasLegacyWebhook } from "./conversationWebhook";
import type { DbSurface } from "./handlers";

export interface ReadInput {
  userId: string | null;
  collection: string;
  operation: "doc" | "docs" | "query";
  id?: string;
  filter?: Record<string, unknown>;
  query?: Record<string, unknown>[];
}

/** The shared room every user may open before joining. */
export const OPEN_ROOM_IDS: ReadonlySet<string> = new Set(["demo-room"]);

const SERVER_ONLY = new Set([
  "bot",
  "chatFileFragment",
  "collabDoc",
  "conversationWebhook",
  "emailQuota",
  "todo",
]);

const asString = (v: unknown): string | null =>
  typeof v === "string" && v ? v : null;

/** Text before the first `:` of a compound doc id. */
const head = (id: string): string => id.split(":", 1)[0] ?? "";

export function createChatReadGuard(
  getDb: () => Pick<DbSurface, "getDoc">,
): (input: ReadInput) => Promise<boolean> {
  const isMember = async (
    conversationId: string,
    userId: string,
  ): Promise<boolean> =>
    Boolean(
      await getDb().getDoc(
        collections.conversationUser,
        `${conversationId}:${userId}`,
      ),
    );

  return async (input) => {
    const { collection, operation, userId } = input;
    if (SERVER_ONLY.has(collection)) return false;

    if (collection === "userPublic") {
      return operation === "doc" && userId !== null && input.id === userId;
    }

    const scoped = [
      "conversation",
      "message",
      "messageReaction",
      "conversationUser",
      "userConversation",
    ];
    // Everything else, including the framework's built-in collections
    // (authIdentity, authEmailCode, authMagicLink, emailSuppression, debug
    // logs), is server-only: the client never reads it through these routes.
    if (!scoped.includes(collection)) return false;
    if (!userId) return false;
    // Aggregation pipelines are not used by the client; refusing them avoids
    // having to prove what a pipeline can reach.
    if (operation === "query") return false;

    if (collection === "userConversation") {
      if (operation === "doc") return input.id?.startsWith(`${userId}:`) ?? false;
      const f = input.filter ?? {};
      return f.userPrivateId === userId || f.userId === userId;
    }

    if (collection === "conversationUser") {
      if (operation === "doc") {
        const id = input.id ?? "";
        if (id.endsWith(`:${userId}`)) return true;
        return isMember(head(id), userId);
      }
      const f = input.filter ?? {};
      if (f.userId === userId) return true;
      const cid = asString(f.conversationId);
      return cid !== null && isMember(cid, userId);
    }

    if (collection === "conversation") {
      const cid = asString(
        operation === "doc" ? input.id : input.filter?._id,
      );
      if (!cid) return false;
      // A row written before the webhook moved to conversationWebhook still
      // carries the signing secret: never serve it. conversationLoad moves
      // it first (server/conversationWebhook.ts).
      const row = await getDb().getDoc(collections.conversation, cid);
      if (row && hasLegacyWebhook(row)) return false;
      if (operation !== "doc") return isMember(cid, userId);
      if (OPEN_ROOM_IDS.has(cid)) return true;
      if (await isMember(cid, userId)) return true;
      // Reading an id nobody holds yet answers null and reveals nothing; the
      // client checks this before creating a conversation it owns.
      return !row;
    }

    // message, messageReaction
    if (operation === "doc") {
      const id = asString(input.id);
      return id !== null && id.includes(":") && isMember(head(id), userId);
    }
    const cid = asString(input.filter?.conversationId);
    return cid !== null && isMember(cid, userId);
  };
}

/** The caller's role in a conversation, or null when not a member. */
export async function memberRole(
  db: Pick<DbSurface, "getDoc">,
  conversationId: string,
  userId: string,
): Promise<string | null> {
  const row = await db.getDoc(
    collections.conversationUser,
    `${conversationId}:${userId}`,
  );
  return row ? (row.role ?? "member") : null;
}

/** Throws unless the caller is a member of the conversation. */
export async function requireMember(
  db: Pick<DbSurface, "getDoc">,
  conversationId: string,
  userId: string,
): Promise<string> {
  const role = await memberRole(db, conversationId, userId);
  if (!role) throw new Error("Not a member of this conversation");
  return role;
}

/**
 * Conversation ids a client may create. Direct chats (`dm-`) are made by the
 * server from both user ids, so a client never names one (it could otherwise
 * claim two other people's future DM). A bot chat id must end with the
 * caller's own id.
 */
export function mayCreateConversationId(id: string, userId: string): boolean {
  if (id.startsWith("dm-")) return false;
  if (id.startsWith("bc-")) return id.endsWith(`-${userId}`);
  return true;
}

/** A bot row as a client may receive it: without `webhookSecret` (the key
 *  that signs the events sent to the bot's app) or `webhookUrl`. */
export function clientBot<T extends Record<string, unknown>>(
  bot: T,
): Omit<T, "webhookSecret" | "webhookUrl"> {
  const { webhookSecret: _secret, webhookUrl: _url, ...rest } = bot;
  return rest;
}
