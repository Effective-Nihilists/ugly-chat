/**
 * A conversation's outbound webhook (cross-app API: `/app/conversation/create`
 * with `webhookUrl` / `webhookSecret`).
 *
 * The URL and signing secret used to sit on the conversation row, which every
 * member reads (trackDoc, conversationLoad), so any member of an app
 * conversation could read the secret and forge signed events to that app.
 * They now live in the server-only `conversationWebhook` collection
 * (`_id` = conversationId), and clients get conversation rows through
 * `clientConversation`, which drops the fields.
 *
 * Rows written before this change still carry the fields. `moveLegacyWebhook`
 * moves them (same values, nothing rotated) the first time the server loads
 * such a conversation, and the read guard refuses generic reads of a row
 * that still carries them, so they are never served in between.
 */
import { dbDefaults } from "ugly-app/shared";
import type { CollectionDef } from "ugly-app/shared";
import { collections } from "../shared/collections";

export interface ConversationWebhookDb {
  getDoc<T>(collection: CollectionDef<T>, id: string): Promise<T | null>;
  setDoc<T>(collection: CollectionDef<T>, doc: T): Promise<boolean>;
}

const WEBHOOK_FIELDS = ["webhookUrl", "webhookSecret"] as const;

/** True when a conversation row still carries webhook fields. */
export function hasLegacyWebhook(conv: Record<string, unknown>): boolean {
  return WEBHOOK_FIELDS.some((f) => conv[f] != null && conv[f] !== "");
}

/** A conversation row as a client may receive it: no webhook URL or secret. */
export function clientConversation<T extends Record<string, unknown>>(
  conv: T,
): T {
  // Both fields are optional in ConversationSchema, so the row type holds.
  const { webhookUrl: _url, webhookSecret: _secret, ...rest } = conv;
  return rest as T;
}

/** Store a conversation's webhook server-side. */
export async function setConversationWebhook(
  db: ConversationWebhookDb,
  conversationId: string,
  url: string,
  secret: string | null,
): Promise<void> {
  await db.setDoc(collections.conversationWebhook, {
    _id: conversationId,
    url,
    secret,
    ...dbDefaults(),
  });
}

/** The webhook to post a conversation's events to, if it has one. */
export async function getConversationWebhook(
  db: Pick<ConversationWebhookDb, "getDoc">,
  conv: Record<string, unknown> & { _id: string },
): Promise<{ url: string; secret: string | null } | null> {
  const row = await db.getDoc(collections.conversationWebhook, conv._id);
  if (row?.url) return { url: row.url, secret: row.secret ?? null };
  // A legacy row not yet moved.
  if (typeof conv.webhookUrl === "string" && conv.webhookUrl) {
    return {
      url: conv.webhookUrl,
      secret:
        typeof conv.webhookSecret === "string" ? conv.webhookSecret : null,
    };
  }
  return null;
}

/**
 * Move a legacy row's webhook fields into `conversationWebhook` and drop them
 * from the conversation. Values are kept as they are. No-op for a clean row.
 */
export async function moveLegacyWebhook(
  db: ConversationWebhookDb,
  conversationId: string,
): Promise<void> {
  const conv = await db.getDoc(collections.conversation, conversationId);
  if (!conv || !hasLegacyWebhook(conv)) return;
  const existing = await db.getDoc(
    collections.conversationWebhook,
    conversationId,
  );
  if (!existing && typeof conv.webhookUrl === "string" && conv.webhookUrl) {
    await setConversationWebhook(
      db,
      conversationId,
      conv.webhookUrl,
      typeof conv.webhookSecret === "string" ? conv.webhookSecret : null,
    );
  }
  await db.setDoc(collections.conversation, {
    ...clientConversation(conv),
    ...dbDefaults(),
    created: conv.created,
  });
}
