/**
 * Request + cron handlers, runtime-agnostic.
 *
 * `createChatHandlers(getDb)` is called by both `server/index.ts` (Node Express
 * adapter, `() => app.db`) and `server/workers.ts` (Cloudflare Workers adapter,
 * `() => getAppContext().typedDb`). Keeping handlers free of a Node `app`
 * closure is what lets the same code run under both adapters.
 */
// Type-only import — value imports from the 'ugly-app' main entry pull the
// whole Node server (vite/pg/http agents) into the Workers bundle.
import type { RequestHandlers } from "ugly-app";
import { ensureIngested, selfOrigin } from "./chatFileIngest";
import {
  conversationCreate as engineConversationCreate,
  conversationLoad as engineConversationLoad,
  conversationMessageCreate as engineConversationMessageCreate,
  conversationMessageReact as engineConversationMessageReact,
  conversationMessageDelete as engineConversationMessageDelete,
  conversationMessageEdit as engineConversationMessageEdit,
  conversationSetTyping as engineConversationSetTyping,
  conversationUserAdd as engineConversationUserAdd,
  conversationUserRemove as engineConversationUserRemove,
  conversationUserUpdateRole as engineConversationUserUpdateRole,
} from "ugly-app/conversation/engine";
import type {
  WorkerHandlers,
  CollectionDef,
  DBObject,
  DocFields,
  GetDocsOptions,
} from "ugly-app/shared";
import { dbDefaults, defaultAvatar } from "ugly-app/shared";
import { nanoid } from "nanoid";
import { getUserToken, backgroundWait } from "ugly-app/server/adapter/workers";
import { triggerBotReplies, getBotConfig, isBot } from "./bots";
import { fireMessageWebhooks } from "./webhooks";
import { unfurlMessageLinks } from "./linkPreview";
import { bumpListForMessage, markRead } from "./listDenorm";
import { UGLY_BOT_ID, FEATURED_BOT_IDS } from "../shared/bots";
import { resolveProfiles, type Profile } from "./profiles";
import {
  videoJoin,
  videoLeave,
  videoEnd,
  videoBotJoin,
  videoPublish,
  videoState,
  videoCaption,
  videoMedia,
  type CallState,
} from "./video";
import { notifyIncomingCall, notifyNewMessage } from "./callNotify";
import {
  realtimeIceServers,
  realtimeNewSession,
  realtimeTracks,
  realtimeRenegotiate,
} from "./realtime";
import { requests } from "../shared/api";
import type { Todo, UserPublicDoc } from "../shared/collections";
import { collections } from "../shared/collections";
import { cronTasks } from "../shared/cron";
import {
  resolveEmailToUser,
  type ResolveEnv,
  type ResolveResult,
} from "./resolveEmail";
import { peopleSharingAConversation } from "./profileGate";
import { clientConversation, moveLegacyWebhook } from "./conversationWebhook";
import {
  OPEN_ROOM_IDS,
  clientBot,
  mayCreateConversationId,
  memberRole,
  requireMember,
} from "./readGuard";

/**
 * An engine result as a client may receive it: the conversation row (bare or
 * under `conversation`) without its webhook URL or secret.
 */
function withClientConversation<T>(loaded: T): T {
  if (!loaded || typeof loaded !== "object") return loaded;
  const obj = loaded as Record<string, unknown>;
  const inner = obj.conversation;
  if (inner && typeof inner === "object") {
    return {
      ...obj,
      conversation: clientConversation(inner as Record<string, unknown>),
    } as T;
  }
  return clientConversation(obj) as T;
}

/** Only owners and members (not viewers) may add people to a conversation. */
async function requireAdder(
  db: Pick<DbSurface, "getDoc">,
  conversationId: string,
  userId: string,
): Promise<void> {
  const role = await requireMember(db, conversationId, userId);
  if (role !== "owner" && role !== "member")
    throw new Error("errorAccessDenied");
}
import {
  directConversationId,
  directConversationPeer,
} from "../shared/conversationId";

/**
 * Resolve one recipient address for the start/group flows.
 *
 * An INVALID address is skipped (null) so one typo doesn't kill the batch. Any
 * OTHER failure — missing UGLY_BOT_TOKEN, lookup outage, bad response — is
 * re-thrown with a message worth showing. Swallowing every error to null turned
 * a config outage into a bogus "No recipients" and a silent dead end: the
 * dialog counted your recipients, then threw them away without a word.
 */
async function resolveRecipient(
  raw: string,
  env: ResolveEnv,
): Promise<ResolveResult | null> {
  try {
    return await resolveEmailToUser(raw, env);
  } catch (err) {
    if (/invalid email/i.test((err as Error).message)) return null;
    console.error("[chat] email lookup failed", err);
    throw new Error(
      "Couldn't look up that email address right now. Please try again.",
    );
  }
}
import { sendInviteEmail } from "./invite";
import { takeEmailQuota } from "./emailQuota";

/**
 * Tell a person added by email that they have a chat. ugly.bot answers every
 * address with an account id (a stub when nobody holds it yet, claimed when
 * they sign up and verify the address), so "found" no longer means "has an
 * account" and the invite path alone would leave a newcomer unaware. The
 * mail goes to the address the caller typed; best-effort.
 */
async function tellAddedByEmail(
  email: string,
  inviterId: string,
  conversationId: string,
): Promise<void> {
  await sendInviteEmail(email, inviterId, conversationId).catch(
    (err: unknown) => {
      console.error("[invite] added-by-email notice failed", err);
    },
  );
}

// Server env access mirrors server/bots.ts (`globalThis.process.env`) — both
// adapters expose ugly.bot creds there.
function getEnv(): ResolveEnv {
  const env =
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env ?? {};
  return { UGLY_BOT_URL: env.UGLY_BOT_URL, UGLY_BOT_TOKEN: env.UGLY_BOT_TOKEN };
}

/**
 * Minimal db surface the handlers need; both adapters' TypedDB satisfy it.
 * Typed generically over `CollectionDef<T>` (mirroring the framework `TypedDB`)
 * so db reads/writes are type-checked at the call site instead of returning
 * `Record<string, unknown>` and forcing a cast on every field access.
 */
export interface DbSurface {
  setDoc<T>(
    collection: CollectionDef<T>,
    doc: T,
    options?: { skipIfExists?: boolean; ifVersion?: number },
  ): Promise<boolean>;
  setDocFields<T extends DBObject>(
    collection: CollectionDef<T>,
    id: string,
    fields: DocFields<T>,
  ): Promise<T>;
  getDoc<T>(collection: CollectionDef<T>, id: string): Promise<T | null>;
  getDocs<T>(
    collection: CollectionDef<T>,
    filter?: Record<string, unknown>,
    options?: GetDocsOptions,
  ): Promise<T[]>;
  // Batch-fetch by id, order-preserving (null for misses). For getter-backed
  // collections (e.g. `userPublic`) this is a cache-hit-per-id + ONE batched
  // resolver call — the conversation-list profile fast path.
  getByIds<T>(
    collection: CollectionDef<T>,
    ids: string[],
  ): Promise<(T | null)[]>;
  deleteDoc(collection: CollectionDef, id: string): Promise<void>;
}

export function createChatHandlers(
  getDb: () => DbSurface,
): RequestHandlers<typeof requests> {
  return {
    createTodo: async (userId, { text }) => {
      const _id = nanoid();
      const todo: Todo = { _id, userId, text, done: false, ...dbDefaults() };
      await getDb().setDoc(collections.todo, todo);
      return { id: _id };
    },

    toggleTodo: async (userId, { todoId }) => {
      const todo = await getDb().getDoc(collections.todo, todoId);
      if (!todo?.userId || todo.userId !== userId)
        throw new Error("Todo not found");
      const updated = { ...todo, done: !todo.done, ...dbDefaults() };
      await getDb().setDoc(collections.todo, updated);
      return { done: updated.done };
    },

    deleteTodo: async (userId, { todoId }) => {
      const todo = await getDb().getDoc(collections.todo, todoId);
      if (!todo?.userId || todo.userId !== userId)
        throw new Error("Todo not found");
      await getDb().deleteDoc(collections.todo, todoId);
      return { ok: true };
    },

    triggerTestError: (_userId, { message }) => {
      throw new Error(message ?? "Test server error triggered intentionally");
    },
    testWorkerThrow: (_userId, { message }) => {
      throw new Error(message ?? "Worker task exception test");
    },
    testWorkerDbMutation: async (
      userId,
      { text },
    ): Promise<{ id: string; verified: boolean }> => {
      const _id = `worker-test-${nanoid()}`;
      const todo: Todo = { _id, userId, text, done: false, ...dbDefaults() };
      await getDb().setDoc(collections.todo, todo);
      const readBack = await getDb().getDoc(collections.todo, _id);
      const verified = readBack?._id === _id && readBack.text === text;
      await getDb().deleteDoc(collections.todo, _id);
      return { id: _id, verified };
    },
    // eslint-disable-next-line @typescript-eslint/require-await
    testWorkerConsoleError: async (_userId, { message }) => {
      console.error(message ?? `[WorkerTest] console.error test ${Date.now()}`);
      return { logged: true };
    },
    // ── Chat (conversation engine) ─────────────────────────────────────────
    conversationCreate: async (userId, input) => {
      const id = input.id ?? nanoid();
      // The engine's create overwrites any existing conversation and makes
      // every listed owner an owner, so a caller could take over someone
      // else's chat by naming its id. Only new ids, owned by the caller.
      if (!mayCreateConversationId(id, userId))
        throw new Error("errorAccessDenied");
      if (input.id && (await getDb().getDoc(collections.conversation, id)))
        throw new Error("Conversation already exists");
      const conv = await engineConversationCreate(
        {
          ...input,
          id,
          type: input.type ?? "group",
          title: input.title ?? "",
          mode: input.mode ?? "public",
          ownerIds: [userId],
          disableJoinMessages: input.disableJoinMessages ?? true,
          // Hidden conversations are disallowed — they never show in the list
          // (conversationListMine filters them), stranding the user. Override
          // any `hidden` that slipped through the input `.catchall`.
          hidden: false,
        },
        userId,
      );
      // Seed a bot member's opening message + starter buttons into the brand-new
      // conversation. The client only calls conversationCreate when the room
      // doesn't exist yet, so this runs once. A button-only bot (no first
      // message) still posts so its starters render.
      // Bot members to greet: ids in the `bots` field PLUS a DM's bot
      // participant (e.g. the canonical Ugly Bot in `<botId>+<userId>`).
      const greetIds = new Set<string>(
        Object.keys(input.bots ?? {}).filter(isBot),
      );
      if (id.includes("+")) {
        for (const p of id.split("+").filter(Boolean)) {
          if (p !== userId && isBot(p)) greetIds.add(p);
        }
      }
      for (const botId of greetIds) {
        const bot = await getBotConfig(getDb(), botId).catch(() => null);
        if (!bot?.firstMessage) continue;
        // Greeting only — starter buttons render persistently above the composer
        // (from the live bot config), so they're always visible, not just on the
        // first (scroll-away) message.
        await engineConversationMessageCreate(
          {
            conversationId: id,
            message: { text: bot.firstMessage, markdown: bot.firstMessage },
          },
          botId,
        ).catch((err: unknown) => {
          console.error("[bots] first message failed", err);
        });
      }
      return withClientConversation(conv);
    },

    // Opening a stale link must never create a DM or subscribe a nonmember.
    // Move legacy secrets before the client's first live document request.
    conversationPrepare: async (userId, { conversationId }) => {
      const db = getDb();
      if (!(await memberRole(db, conversationId, userId)))
        return { allowed: false };
      await moveLegacyWebhook(db, conversationId);
      const row = await db.getDoc(
        collections.userConversation,
        `${userId}:${conversationId}`,
      );
      return { allowed: true, ...(row?.title ? { title: row.title } : {}) };
    },

    conversationLoad: async (userId, input) => {
      // An existing conversation opens only for its members (the engine hands
      // anyone a viewer role, and `joinChat` would add them). An id that is
      // not a conversation is a user id: the engine opens or makes that DM.
      const target = input.conversationOrUserId;
      const open = OPEN_ROOM_IDS.has(target);
      if (
        !open &&
        (await getDb().getDoc(collections.conversation, target)) &&
        !(await memberRole(getDb(), target, userId))
      )
        throw new Error("errorAccessDenied");
      // Move a legacy row's webhook secret off the conversation before the
      // client tracks it (server/conversationWebhook.ts).
      await moveLegacyWebhook(getDb(), target);
      const loaded: unknown = withClientConversation(
        await engineConversationLoad(
          open ? input : { ...input, joinChat: false },
          userId,
        ),
      );
      // Opening a conversation marks it read (zero unread + stamp viewed) and
      // un-hides it — app-created chats (e.g. Ugly Love) start `hidden`, so
      // engagement is what surfaces them ("if I can see it, it's in my list").
      const loadedId = (loaded as { conversation?: { _id?: string } } | null)
        ?.conversation?._id;
      if (loadedId) {
        void markRead(getDb(), loadedId, userId).catch((err: unknown) => {
          console.error("[conv] markRead on load failed", err);
        });
      }
      return loaded;
    },

    conversationMessageCreate: async (userId, input) => {
      // Posting is not a way in. The engine refuses a non-member only in
      // `mode: 'private'` conversations; in any other mode (bot chats, which
      // have guessable `bc-<bot>-<user>` ids, and every conversation created
      // with the default "public" mode) it ADDS the poster as a member, after
      // which the read guard serves them the whole history. Only the shared
      // Demo Room may still be joined by posting.
      if (!OPEN_ROOM_IDS.has(input.conversationId))
        await requireMember(getDb(), input.conversationId, userId);
      const msg: unknown = await engineConversationMessageCreate(
        { ...input, message: { ...input.message } },
        userId,
      );
      // Every side effect below goes through backgroundWait: a bare `void`
      // promise is cancelled once a Workers fetch returns its response, and
      // sends over MCP (Ugly Studio's voice agent) and POST /api run in a
      // plain fetch, not the SessionDO. waitUntil keeps them alive.
      // Denormalize the sidebar: refresh every member's last-message preview,
      // +1 unread for recipients (sender marked read), bump recency, un-hide.
      const previewText = input.message.text ?? input.message.markdown ?? "";
      backgroundWait(
        bumpListForMessage(
          getDb(),
          input.conversationId,
          previewText,
          userId,
        ).catch((err: unknown) => {
          console.error("[conv] list denorm failed", err);
        }),
      );
      // Push the other member(s) so they're notified when ugly.chat isn't focused.
      backgroundWait(
        notifyNewMessage(
          getDb(),
          input.conversationId,
          userId,
          previewText,
        ).catch((err: unknown) => {
          console.error("[conv] message push failed", err);
        }),
      );
      // Built-in/custom bots WITHOUT a webhook reply via textGen here. App bots
      // (with a webhookUrl) are driven by their owning app instead — see
      // fireMessageWebhooks, which notifies the conversation + bot webhooks.
      backgroundWait(
        triggerBotReplies(
          getDb(),
          {
            conversation: collections.conversation,
            message: collections.message,
          },
          input.conversationId,
          userId,
        ).catch((err: unknown) => {
          console.error("[bots] reply failed", err);
        }),
      );
      backgroundWait(
        fireMessageWebhooks(
          getDb(),
          "message.created",
          input.conversationId,
          msg as Record<string, unknown>,
        ).catch((err: unknown) => {
          console.error("[webhook] fire failed", err);
        }),
      );
      // Unfurl any links into a `linkPreviews` card (best-effort, async).
      backgroundWait(
        unfurlMessageLinks(
          getDb(),
          msg as Parameters<typeof unfurlMessageLinks>[1],
        ).catch((err: unknown) => {
          console.error("[unfurl] failed", err);
        }),
      );
      return msg;
    },

    conversationSetTyping: async (userId, input) => {
      await requireMember(getDb(), input.conversationId, userId);
      return engineConversationSetTyping(
        {
          conversationId: input.conversationId,
          start: input.start ?? undefined,
        },
        userId,
      );
    },

    conversationMessageReact: async (userId, input): Promise<unknown> => {
      await requireMember(getDb(), input.conversationId, userId);
      return engineConversationMessageReact(input, userId);
    },

    conversationMessageDelete: async (userId, input) => {
      await requireMember(getDb(), input.conversationId, userId);
      return engineConversationMessageDelete(
        {
          ...input,
          messageId: input.messageId.includes(":")
            ? input.messageId
            : `${input.conversationId}:${input.messageId}`,
        },
        userId,
      );
    },

    conversationMessageEdit: async (userId, input) => {
      // A member who was removed may no longer edit what they wrote.
      if (!OPEN_ROOM_IDS.has(input.conversationId))
        await requireMember(getDb(), input.conversationId, userId);
      // The engine's edit ignores userId, so enforce "own messages only" here.
      const shortId = input.messageId.includes(":")
        ? input.messageId.split(":").slice(1).join(":")
        : input.messageId;
      const stored = await getDb().getDoc(
        collections.message,
        `${input.conversationId}:${shortId}`,
      );
      if (!stored) throw new Error("Message not found");
      if (stored.userId !== userId)
        throw new Error("Can only edit your own messages");
      const updated: unknown = await engineConversationMessageEdit(
        {
          conversationId: input.conversationId,
          messageId: shortId,
          message: { markdown: input.markdown, edited: Date.now() },
        },
        userId,
      );
      // Re-unfurl links on the edited body (best-effort).
      void unfurlMessageLinks(
        getDb(),
        updated as Parameters<typeof unfurlMessageLinks>[1],
      ).catch((err: unknown) => {
        console.error("[unfurl] edit failed", err);
      });
      return updated;
    },

    conversationMessageSearch: async (userId, input) => {
      const db = getDb();
      const query = input.search.trim().toLowerCase();
      if (!query) return { items: [] };
      // Non-FTS search (Postgres full-text dropped in the D1 migration): resolve
      // the access-controlled set of conversations, fetch a bounded, INDEXED
      // page of recent messages per conversation (getDocs by conversationId,
      // sort created), then substring-filter in JS.
      let convIds: string[];
      if (input.conversationId) {
        const member = await db.getDoc(
          collections.userConversation,
          `${userId}:${input.conversationId}`,
        );
        if (!member) return { items: [] };
        convIds = [input.conversationId];
      } else {
        const ucs = await db.getDocs(collections.userConversation, {
          userPrivateId: userId,
        });
        // Bound the fan-out: search the user's most-recent conversations only.
        convIds = ucs
          .map((u) => u.conversationId)
          .filter(Boolean)
          .slice(0, 20);
      }
      if (convIds.length === 0) return { items: [] };
      const limit = input.limit ?? 50;
      const items: unknown[] = [];
      for (const conversationId of convIds) {
        const msgs = await db.getDocs(
          collections.message,
          { conversationId },
          { sort: { created: -1 }, limit: 200 },
        );
        for (const m of msgs) {
          if (m.deleted === true) continue;
          const hay = `${m.text ?? ""}\n${m.markdown ?? ""}`.toLowerCase();
          if (hay.includes(query)) items.push(m);
          if (items.length >= limit) break;
        }
        if (items.length >= limit) break;
      }
      return { items };
    },

    // ── Video call lifecycle ───────────────────────────────────────────────
    conversationVideoJoin: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      const call = await videoJoin(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
      );
      // Ring the other participant(s) via push (best-effort; only on call start).
      backgroundWait(
        notifyIncomingCall(getDb(), input.conversationId, userId, call),
      );
      return call;
    },
    conversationVideoLeave: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      return videoLeave(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
      );
    },
    conversationVideoEnd: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      return videoEnd(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
      );
    },
    conversationVideoBotJoin: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      return videoBotJoin(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        input.botId,
      );
    },
    conversationVideoMedia: async (userId, input): Promise<{ ok: boolean }> => {
      await requireMember(getDb(), input.conversationId, userId);
      await videoMedia(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
        input.micOn,
        input.camOn,
      );
      return { ok: true };
    },
    // Passing userId lets this double as the in-call heartbeat (only joined
    // clients poll it), which is what ages out abandoned/crashed participants.
    conversationVideoState: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      return videoState(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
      );
    },
    conversationVideoPublish: async (userId, input): Promise<CallState> => {
      await requireMember(getDb(), input.conversationId, userId);
      return videoPublish(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
        input.sessionId,
        input.tracks,
      );
    },

    conversationCaption: async (userId, input): Promise<{ ok: boolean }> => {
      await requireMember(getDb(), input.conversationId, userId);
      await videoCaption(
        getDb(),
        { conversation: collections.conversation },
        input.conversationId,
        userId,
        input.text,
        input.final,
        (input as { typed?: boolean }).typed === true,
      );
      return { ok: true };
    },

    /**
     * Extract an attached PDF so the model can read it.
     *
     * Membership-gated: fragments are conversation-scoped, so writing them is
     * only allowed for someone already in that conversation.
     */
    chatFileIngest: async (userId, input) => {
      const db = getDb();
      const member = await db.getDoc(
        collections.conversationUser,
        `${input.conversationId}:${userId}`,
      );
      if (!member) {
        return { ok: false, pageCount: 0, chunks: 0, reason: "not-a-member" };
      }
      return ensureIngested(db, {
        conversationId: input.conversationId,
        fileUrl: input.fileUrl,
        fileName: input.fileName,
        selfOrigin: selfOrigin(),
      });
    },

    // ── Cloudflare Realtime broker ─────────────────────────────────────────
    realtimeIceServers: async () => realtimeIceServers(),
    realtimeNewSession: async () => realtimeNewSession(),
    realtimeTracks: async (_userId, input) =>
      realtimeTracks(input.sessionId, input.body),
    realtimeRenegotiate: async (_userId, input) =>
      realtimeRenegotiate(input.sessionId, input.body),

    // Names only the caller and people who share a conversation with them;
    // bots resolve for everyone. See server/profileGate.ts.
    profilesGet: async (userId, input): Promise<{ profiles: Profile[] }> => {
      const db = getDb();
      const ids = input.userIds.slice(0, 100);
      const allowed = await peopleSharingAConversation(db, userId, ids);
      return {
        profiles: await resolveProfiles(db, ids, (id) => allowed.has(id)),
      };
    },

    // ── Conversation list (sidebar / chat home) ────────────────────────────
    conversationListMine: async (
      userId,
    ): Promise<{ conversations: ConversationListRow[] }> => {
      // The engine keys userConversation by `userPrivateId` and denormalizes
      // the sidebar fields onto it (title/image/notificationText/count).
      const db = getDb();
      // Filter hidden conversations in SQL, not JS. A power user can accumulate
      // thousands of userConversation rows (mostly hidden); fetching them all
      // and discarding in JS transferred ~1MB+ and was the sidebar bottleneck.
      // `$ne` is null-inclusive (Mongo semantics), so rows with no `visibility`
      // set are still returned (they default to visible).
      const ucs = await db.getDocs(collections.userConversation, {
        userPrivateId: userId,
        visibility: { $ne: "hidden" },
      });
      const rows: ConversationListRow[] = ucs
        .map((u) => ({
          conversationId: u.conversationId,
          title: u.title! || "",
          image: u.image ?? null,
          type: u.type! || "group",
          preview: u.notificationText! || "",
          unread: u.notificationCount ?? 0,
          pinned: u.visibility === "pinned",
          lastActivity: toMillis(u.updated),
        }))
        .filter((r) => r.conversationId !== "");

      // Backfill the row avatar for 1:1 bot chats (`bc-<botId>-<userId>`) that
      // never stored a conversation image — otherwise the sidebar shows a bare
      // letter monogram next to the bot's real logo in the thread. Parse the
      // botId off the id (userId is known), then resolve all bot avatars in one
      // batched call.
      const botIdOf = (convId: string): string | null =>
        convId.startsWith("bc-") && convId.endsWith(`-${userId}`)
          ? convId.slice(3, convId.length - userId.length - 1) || null
          : null;
      const missing = rows.filter((r) => !r.image && botIdOf(r.conversationId));
      if (missing.length > 0) {
        const botIds = [
          ...new Set(missing.map((r) => botIdOf(r.conversationId)!)),
        ];
        const avatarById = new Map(
          (await resolveProfiles(db, botIds)).map((p) => [
            p.id,
            p.avatar.image.uri,
          ]),
        );
        for (const r of rows) {
          const bid = botIdOf(r.conversationId);
          if (!r.image && bid) r.image = avatarById.get(bid) ?? null;
        }
      }

      rows.sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) ||
          b.lastActivity - a.lastActivity,
      );

      // DM/1:1 conversations carry no title — ugly.bot shows the *other*
      // participant's name + avatar. DM ids are `{otherId}+{myUserId}`. Resolve
      // the most-recent ones in one batch via the getter-backed `userPublic`
      // collection (cache hits per-id + ONE batched ugly.bot call for misses).
      // Rows are pre-sorted so the visible top conversations get resolved first.
      // The Ugly Bot DM is auto-created with title 'Ugly Bot' (so it'd skip the
      // `!r.title` filter) but still needs its avatar resolved — include any DM
      // whose other participant is the canonical bot regardless of title.
      const dmRows = rows
        .filter((r) => {
          const other = deriveOtherUserId(r.conversationId, userId);
          return !!other && (!r.title || other === UGLY_BOT_ID);
        })
        .slice(0, 90);
      const otherIds = [
        ...new Set(
          dmRows.map((r) => deriveOtherUserId(r.conversationId, userId)!),
        ),
      ];
      if (otherIds.length > 0) {
        // Resolve names/avatars for the DM peers. Human peers go through the
        // getter-backed `userPublic` collection: `getByIds` serves cache hits
        // per-id and resolves all misses in ONE batched ugly.bot call (replacing
        // the old sequential `resolveProfiles` loop — the sidebar bottleneck).
        // `bot-` peers (the canonical Ugly Bot DM) aren't in ugly.bot's profile
        // graph — their name/avatar live in the local `bot` collection — so they
        // resolve via `getBotConfig` instead.
        const byId = new Map<
          string,
          { name: string; avatarUrl: string | null }
        >();
        const botIds = otherIds.filter((id) => isBot(id));
        const humanIds = otherIds.filter((id) => !isBot(id));

        if (humanIds.length > 0) {
          const docs = await getDb().getByIds<UserPublicDoc>(
            collections.userPublic,
            humanIds,
          );
          humanIds.forEach((id, i) => {
            const doc = docs[i];
            if (doc)
              byId.set(id, {
                name: doc.name ?? id.slice(0, 8),
                avatarUrl: doc.avatarUrl ?? null,
              });
          });
        }
        await Promise.all(
          botIds.map(async (id) => {
            const cfg = await getBotConfig(getDb(), id);
            byId.set(id, {
              name: cfg?.name ?? id.slice(0, 8),
              avatarUrl: cfg?.avatar.image.uri ?? null,
            });
          }),
        );

        for (const r of dmRows) {
          const other = deriveOtherUserId(r.conversationId, userId)!;
          const p = byId.get(other);
          if (p) {
            if (!r.title) r.title = p.name;
            // Canonical bot: pin its avatar even over a stale/blank image.
            if (
              other === UGLY_BOT_ID ? !!p.avatarUrl : !r.image && !!p.avatarUrl
            ) {
              r.image = p.avatarUrl;
            }
          }
        }
      }

      return { conversations: rows };
    },

    // Only the shared open rooms can be joined by id. Every other group is
    // joined by an existing member adding you ("private" in the engine still
    // lets anyone add anyone).
    conversationJoin: async (userId, input): Promise<unknown> => {
      if (!OPEN_ROOM_IDS.has(input.conversationId))
        throw new Error("errorAccessDenied");
      return engineConversationUserAdd(
        {
          conversationId: input.conversationId,
          userId,
          role: "member",
          visibility: "visible",
        },
        userId,
      );
    },

    conversationMarkRead: async (userId, input): Promise<{ ok: boolean }> => {
      await requireMember(getDb(), input.conversationId, userId);
      await markRead(getDb(), input.conversationId, userId);
      return { ok: true };
    },

    conversationReadState: async (userId, input) => {
      if (!input.conversationId || !userId) return { readers: [] };
      const db = getDb();
      const self = await db.getDoc(
        collections.conversationUser,
        `${input.conversationId}:${userId}`,
      );
      if (!self) return { readers: [] };
      const rows = await db.getDocs(collections.userConversation, {
        conversationId: input.conversationId,
      });
      const readers = rows
        .map((uc) => ({
          userId: uc.userPrivateId ?? "",
          viewed: typeof uc.viewed === "number" ? uc.viewed : 0,
        }))
        .filter(
          (r) =>
            r.userId && r.userId !== userId && !isBot(r.userId) && r.viewed > 0,
        );
      return { readers };
    },

    conversationPinMessage: async (userId, input): Promise<{ ok: boolean }> => {
      if (!input.conversationId || !userId) return { ok: false };
      const db = getDb();
      // Members only (the pin is shared by the whole conversation).
      const member = await db.getDoc(
        collections.conversationUser,
        `${input.conversationId}:${userId}`,
      );
      if (!member) throw new Error("Not a member of this conversation");
      const conv = await db.getDoc(
        collections.conversation,
        input.conversationId,
      );
      if (!conv) throw new Error("Conversation not found");
      await db.setDoc(collections.conversation, {
        ...conv,
        pinnedMessageId: input.messageId,
        updated: new Date(),
      });
      return { ok: true };
    },

    conversationSetPinned: async (userId, input): Promise<{ ok: boolean }> => {
      const db = getDb();
      const uc = await db.getDoc(
        collections.userConversation,
        `${userId}:${input.conversationId}`,
      );
      if (!uc) throw new Error("Not a member of this conversation");
      // Toggle between pinned and visible — don't resurrect a hidden row.
      if (uc.visibility === "hidden") return { ok: false };
      await db.setDoc(collections.userConversation, {
        ...uc,
        visibility: input.pinned ? "pinned" : "visible",
        updated: new Date(),
      });
      return { ok: true };
    },

    conversationSetBotModel: async (
      userId,
      input,
    ): Promise<{ ok: boolean }> => {
      const db = getDb();
      // Membership check (same shape as conversationSetPinned).
      const uc = await db.getDoc(
        collections.userConversation,
        `${userId}:${input.conversationId}`,
      );
      if (!uc) throw new Error("Not a member of this conversation");
      const conv = await db.getDoc(
        collections.conversation,
        input.conversationId,
      );
      if (!conv) throw new Error("Conversation not found");
      const bots = {
        ...((conv.bots as
          Record<string, Record<string, unknown>> | undefined) ?? {}),
      };
      if (!bots[input.botId])
        throw new Error("Bot is not a member of this conversation");
      // Patch only the provided fields (mode / text model / image model / size).
      const patch: Record<string, unknown> = { ...bots[input.botId] };
      if (input.model !== undefined) patch.model = input.model;
      if (input.mode !== undefined) patch.mode = input.mode;
      if (input.imageModel !== undefined) patch.imageModel = input.imageModel;
      if (input.imageSize !== undefined) patch.imageSize = input.imageSize;
      bots[input.botId] = patch;
      await db.setDoc(collections.conversation, {
        ...conv,
        bots,
        updated: new Date(),
      });
      return { ok: true };
    },

    // The caller's own profile (name + avatar), resolved like any participant.
    userProfileGet: async (
      userId,
    ): Promise<{ name: string | null; avatarUrl: string | null }> => {
      const [p] = await resolveProfiles(getDb(), [userId]);
      return { name: p?.name ?? null, avatarUrl: p?.avatar.image.uri ?? null };
    },

    // Update the caller's name/avatar: write through to ugly.bot's federated
    // profile (userUpdate, authed as the end user). ugly.bot is the source of
    // truth — no local cache; the client re-reads the profile after updating.
    userProfileUpdate: async (
      userId,
      input,
    ): Promise<{
      ok: boolean;
      name: string | null;
      avatarUrl: string | null;
    }> => {
      const base = getEnv().UGLY_BOT_URL ?? "https://ugly.bot";
      const token = getUserToken();
      if (token) {
        const fields: Record<string, unknown> = {};
        if (input.name !== undefined) fields.name = input.name;
        if (input.avatarUrl !== undefined) fields.avatar = input.avatarUrl;
        if (Object.keys(fields).length > 0) {
          const res = await fetch(`${base}/api/userUpdate`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": `Bearer ${token}`,
            },
            body: JSON.stringify({ input: fields }),
          });
          if (!res.ok) throw new Error(`userUpdate HTTP ${res.status}`);
        }
      }
      return {
        ok: true,
        name: input.name ?? null,
        avatarUrl: input.avatarUrl ?? null,
      };
    },

    // Distinct humans the caller shares conversations with (their "contacts") —
    // the candidate pool for adding members, no global directory required.
    // Resolve an address to a person BEFORE the user commits to messaging them.
    // Same resolver the start/group flows already use, just answered up front so
    // "who am I about to talk to?" isn't answered only after the fact.
    emailLookup: async (userId, input) => {
      await takeEmailQuota(getDb(), userId, 1);
      let r: ResolveResult | null;
      try {
        r = await resolveEmailToUser(input.email, getEnv());
      } catch (err) {
        if (/invalid email/i.test((err as Error).message))
          return { status: "invalid" as const };
        throw new Error(
          "Couldn't look up that email address right now. Please try again.",
        );
      }
      if (r.status !== "found") return { status: "invite" as const };
      // Never the person's name or picture: that would tell the caller whose
      // address they typed (and that it has an account).
      // Nor the account id: with it the caller could add the person to a
      // group of their own and read their name back.
      return { status: "found" as const, name: r.email, avatarUrl: null };
    },

    userContacts: async (userId) => {
      const db = getDb();
      const ucs = await db.getDocs(collections.userConversation, {
        userPrivateId: userId,
      });
      const convIds = ucs
        .map((u) => u.conversationId)
        .filter(Boolean)
        .slice(0, 200);
      if (convIds.length === 0) return { users: [] };
      const cus = await db.getDocs(collections.conversationUser, {
        conversationId: { $in: convIds },
      });
      const ids = [
        ...new Set(
          cus
            .map((r) => r.userId)
            .filter((id) => id && id !== userId && !isBot(id)),
        ),
      ].slice(0, 100);
      if (ids.length === 0) return { users: [] };
      const profiles = await resolveProfiles(db, ids);
      return {
        users: profiles
          .filter((p) => !p.isBot)
          .map((p) => ({ userId: p.id, name: p.name, avatar: p.avatar })),
      };
    },

    // ── Group membership admin ──────────────────────────────────────────────
    conversationMembers: async (userId, input) => {
      if (!input.conversationId || !userId) return { members: [] };
      const db = getDb();
      // Only members may view the roster.
      const self = await db.getDoc(
        collections.conversationUser,
        `${input.conversationId}:${userId}`,
      );
      if (!self) return { members: [] };
      const rows = await db.getDocs(collections.conversationUser, {
        conversationId: input.conversationId,
      });
      const profiles = await resolveProfiles(
        db,
        rows.map((r) => r.userId).filter(Boolean),
      );
      const byId = new Map(profiles.map((p) => [p.id, p]));
      const members = rows
        .map((r) => {
          const id = r.userId;
          const p = byId.get(id);
          return {
            userId: id,
            role: r.role ?? "member",
            name: p?.name ?? id.slice(0, 8),
            avatar: p?.avatar ?? defaultAvatar,
            isBot: p?.isBot ?? isBot(id),
          };
        })
        .filter((m) => m.userId);
      return { members };
    },

    conversationMemberAdd: async (userId, input) => {
      await requireAdder(getDb(), input.conversationId, userId);
      const res: unknown = await engineConversationUserAdd(
        {
          conversationId: input.conversationId,
          userId: input.userId,
          role: input.role ?? "member",
          visibility: "visible",
        },
        userId,
      );
      await postSystemMessage(input.conversationId, "memberAdd", input.userId);
      return res;
    },

    conversationMemberRemove: async (userId, input) => {
      const res: unknown = await engineConversationUserRemove(
        { conversationId: input.conversationId, userId: input.userId },
        userId,
      );
      // A self-removal reads as "left"; removing someone else reads as "removed".
      await postSystemMessage(
        input.conversationId,
        input.userId === userId ? "memberLeave" : "memberRemove",
        input.userId,
      );
      return res;
    },

    conversationMemberRole: async (userId, input): Promise<unknown> =>
      engineConversationUserUpdateRole(
        {
          conversationId: input.conversationId,
          userId: input.userId,
          role: input.role,
        },
        userId,
      ),

    conversationDelete: async (userId, input): Promise<{ ok: boolean }> => {
      if (!input.conversationId || !userId) return { ok: false };
      const db = getDb();
      const self = await db.getDoc(
        collections.conversationUser,
        `${input.conversationId}:${userId}`,
      );
      if (self?.role !== "owner") {
        throw new Error("Only an owner can delete this conversation");
      }
      // The typed DB cascades to children (message, messageReaction,
      // conversationUser, userConversation — all `cascadeFrom: 'conversation'`),
      // so this single delete removes the conversation from everyone's list and
      // wipes its messages. trackDocs delete-notifications update clients live.
      await db.deleteDoc(collections.conversation, input.conversationId);
      await db.deleteDoc(collections.conversationWebhook, input.conversationId);
      return { ok: true };
    },

    // ── Email-keyed flows ────────────────────────────────────────────────────
    // Answers only whether the address can be added; the id stays on the
    // server (conversationMemberAddByEmail adds the person itself).
    resolveEmail: async (userId, input) => {
      await takeEmailQuota(getDb(), userId, 1);
      const r = await resolveEmailToUser(input.email, getEnv());
      return r.status === "found"
        ? { status: "found" as const }
        : { status: "invite" as const, email: r.email };
    },

    conversationMemberAddByEmail: async (userId, input) => {
      await requireAdder(getDb(), input.conversationId, userId);
      await takeEmailQuota(getDb(), userId, 1);
      let r: ResolveResult;
      try {
        r = await resolveEmailToUser(input.email, getEnv());
      } catch (err) {
        if (/invalid email/i.test((err as Error).message))
          return { status: "invalid" as const };
        throw new Error(
          "Couldn't look up that email address right now. Please try again.",
        );
      }
      if (r.status !== "found") return { status: "invite" as const };
      await engineConversationUserAdd(
        {
          conversationId: input.conversationId,
          userId: r.userId,
          role: input.role ?? "member",
          visibility: "visible",
        },
        userId,
      );
      await postSystemMessage(input.conversationId, "memberAdd", r.userId);
      return { status: "added" as const };
    },

    conversationCreateDirect: async (userId, input) => {
      await takeEmailQuota(getDb(), userId, 1);
      const r = await resolveEmailToUser(input.email, getEnv());
      if (r.status === "invite") {
        await sendInviteEmail(r.email, userId).catch((err: unknown) => {
          console.error("[invite] direct invite failed", err);
        });
        return { conversationId: "", invited: true };
      }
      const id = directConversationId(userId, r.userId);
      const existing = await getDb().getDoc(collections.conversation, id);
      if (!existing) {
        // Same trap as conversationStart's 1:1 branch: conversationCreate has
        // already added both ownerIds, and conversationUserAdd hard-rejects any
        // conversation whose type isn't 'group' — so the follow-up call threw
        // errorAccessDenied and no direct conversation could be created here.
        await engineConversationCreate(
          {
            id,
            type: "direct",
            title: "",
            mode: "private",
            ownerIds: [userId, r.userId],
          },
          userId,
        );
        if (r.userId !== userId) await tellAddedByEmail(r.email, userId, id);
      }
      return { conversationId: id, invited: false };
    },

    groupCreate: async (userId, input) => {
      // Every new group mails every address in it: spend the budget first.
      await takeEmailQuota(getDb(), userId, new Set(input.emails).size);
      const id = `grp-${userId}-${Date.now().toString(36)}`;
      await engineConversationCreate(
        {
          id,
          type: "group",
          title: input.title ?? "New group",
          mode: "private",
          ownerIds: [userId],
        },
        userId,
      );
      const invited: string[] = [];
      for (const raw of input.emails) {
        const r = await resolveRecipient(raw, getEnv());
        if (!r) continue;
        if (r.status === "found") {
          await engineConversationUserAdd(
            {
              conversationId: id,
              userId: r.userId,
              role: "member",
              visibility: "visible",
            },
            userId,
          );
          if (r.userId !== userId) await tellAddedByEmail(r.email, userId, id);
        } else {
          await sendInviteEmail(r.email, userId, id).catch((err: unknown) => {
            console.error("[invite] group invite failed", err);
          });
          invited.push(r.email);
        }
      }
      return { conversationId: id, invited };
    },

    // userId-aware start: picked contacts (userIds) + typed emails. One person
    // total → 1:1 (reuses the deterministic direct id); 2+ → a new group.
    conversationStart: async (
      userId,
      input,
    ): Promise<{ conversationId: string; invited: string[] }> => {
      const picked = [
        ...new Set((input.userIds ?? []).filter((id) => id && id !== userId)),
      ];
      await takeEmailQuota(getDb(), userId, new Set(input.emails ?? []).size);
      const invited: string[] = [];
      const fromEmail: string[] = [];
      // Typed addresses of the people found by email, told once they are in.
      const addedByEmail = new Map<string, string>();
      for (const raw of input.emails ?? []) {
        const r = await resolveRecipient(raw, getEnv());
        if (!r) continue;
        if (r.status === "found") {
          fromEmail.push(r.userId);
          if (r.userId !== userId) addedByEmail.set(r.userId, r.email);
        } else invited.push(r.email);
      }
      const tellAdded = async (conversationId: string, ids: string[]) => {
        for (const id of ids) {
          const email = addedByEmail.get(id);
          if (email) await tellAddedByEmail(email, userId, conversationId);
        }
      };
      const members = [...new Set([...picked, ...fromEmail])];
      if (members.length === 0 && invited.length === 0)
        throw new Error("No recipients");

      // 1:1 — exactly one known person and nobody to invite.
      if (members.length === 1 && invited.length === 0) {
        const other = members[0]!;
        const id = directConversationId(userId, other);
        const existing = await getDb().getDoc(collections.conversation, id);
        if (!existing) {
          // conversationCreate already inserts a conversationUser + userConversation
          // for every ownerId, so both people are members here. Do NOT follow up
          // with conversationUserAdd: it hard-rejects any conversation whose type
          // isn't 'group' (errorAccessDenied), which killed every new 1:1.
          await engineConversationCreate(
            {
              id,
              type: "direct",
              title: "",
              mode: "private",
              ownerIds: [userId, other],
            },
            userId,
          );
          await tellAdded(id, [other]);
        }
        return { conversationId: id, invited: [] };
      }

      // Only an invite (no known members) — mirror conversationCreateDirect's invite path.
      if (members.length === 0 && invited.length === 1) {
        await sendInviteEmail(invited[0]!, userId).catch((err: unknown) => {
          console.error("[invite] direct invite failed", err);
        });
        return { conversationId: "", invited };
      }

      // Group.
      const id = `grp-${userId}-${Date.now().toString(36)}`;
      await engineConversationCreate(
        {
          id,
          type: "group",
          title: input.title ?? "New group",
          mode: "private",
          ownerIds: [userId],
        },
        userId,
      );
      for (const m of members) {
        await engineConversationUserAdd(
          {
            conversationId: id,
            userId: m,
            role: "member",
            visibility: "visible",
          },
          userId,
        );
      }
      for (const email of invited) {
        await sendInviteEmail(email, userId, id).catch((err: unknown) => {
          console.error("[invite] group invite failed", err);
        });
      }
      await tellAdded(id, members);
      return { conversationId: id, invited };
    },

    // ── Custom bots (config-only personas) ──────────────────────────────────
    botCreate: async (userId, input): Promise<{ botId: string }> => {
      const botId = `bot-${nanoid()}`;
      await getDb().setDoc(collections.bot, {
        _id: botId,
        ownerId: userId,
        name: input.name,
        instruction: input.instruction ?? "",
        model: input.model ?? "deepseek_v4_flash",
        avatar: input.avatar ?? defaultAvatar,
        firstMessage: input.firstMessage ?? null,
        buttons: input.buttons ?? [],
        characterId: input.characterId ?? null,
        characterThumbnail: input.characterThumbnail ?? null,
        ...dbDefaults(),
      });
      return { botId };
    },

    botUpdate: async (userId, input): Promise<{ ok: boolean }> => {
      const existing = await getDb().getDoc(collections.bot, input.botId);
      if (existing?.ownerId !== userId) throw new Error("Bot not found");
      const patch: Record<string, unknown> = {};
      for (const k of [
        "name",
        "instruction",
        "model",
        "avatar",
        "firstMessage",
        "buttons",
        "characterId",
        "characterThumbnail",
      ] as const) {
        if (input[k] !== undefined) patch[k] = input[k];
      }
      await getDb().setDoc(collections.bot, {
        ...existing,
        ...patch,
        ...dbDefaults(),
      });
      return { ok: true };
    },

    botGet: async (_userId, input) => {
      const bot = await getDb().getDoc(collections.bot, input.botId);
      return bot ? clientBot(bot) : null;
    },

    botListMine: async (
      userId,
    ): Promise<{ bots: Record<string, unknown>[] }> => {
      const bots = await getDb().getDocs(collections.bot, { ownerId: userId });
      bots.sort((a, b) => toMillis(b.updated) - toMillis(a.updated));
      return { bots: bots.map(clientBot) };
    },

    // Curated built-in bots surfaced to every user (fresh accounts own no custom
    // bots, so `botListMine` is empty and the flagship Ugly Bot was unreachable
    // from the UI). Returns only the featured bots whose config rows actually
    // exist, so a missing/renamed built-in silently drops out instead of erroring.
    botListFeatured: async (): Promise<{ bots: Record<string, unknown>[] }> => {
      const docs = await Promise.all(
        FEATURED_BOT_IDS.map((id) =>
          getDb()
            .getDoc(collections.bot, id)
            .catch(() => null),
        ),
      );
      return { bots: docs.filter((d) => d != null).map(clientBot) };
    },

    botDelete: async (userId, input): Promise<{ ok: boolean }> => {
      const existing = await getDb().getDoc(collections.bot, input.botId);
      if (existing?.ownerId !== userId) throw new Error("Bot not found");
      await getDb().deleteDoc(collections.bot, input.botId);
      return { ok: true };
    },

    // Wipe a conversation's messages (used by the bot-chat "Clear chat" menu).
    // Allowed only for a participant/owner; re-seeds the bot's greeting after.
    conversationClear: async (userId, input): Promise<{ ok: boolean }> => {
      const db = getDb();
      const conv = await db.getDoc(
        collections.conversation,
        input.conversationId,
      );
      if (!conv) throw new Error("Conversation not found");
      const owners = (conv.ownerIds as string[] | undefined) ?? [];
      if (!owners.includes(userId) && !input.conversationId.endsWith(userId)) {
        throw new Error("Not allowed");
      }
      // Delete in batches until none remain — getDocs pages, so a single pass
      // only wipes the first page (why a long migrated DM looked like it did
      // nothing). Bounded guard so a bug can't loop forever.
      for (let guard = 0; guard < 200; guard++) {
        const msgs = await db.getDocs(
          collections.message,
          { conversationId: input.conversationId },
          { limit: 500 },
        );
        if (msgs.length === 0) break;
        for (const m of msgs) await db.deleteDoc(collections.message, m._id);
        if (msgs.length < 500) break;
      }
      // Re-seed the bot's greeting so a cleared bot chat starts fresh.
      const botsField = conv.bots ?? {};
      for (const botId of Object.keys(botsField)) {
        if (!isBot(botId)) continue;
        const bot = await getBotConfig(db, botId).catch(() => null);
        if (!bot?.firstMessage) continue;
        await engineConversationMessageCreate(
          {
            conversationId: input.conversationId,
            message: { text: bot.firstMessage, markdown: bot.firstMessage },
          },
          botId,
        ).catch(() => undefined);
      }
      return { ok: true };
    },
  } satisfies RequestHandlers<typeof requests>;
}

interface ConversationListRow {
  conversationId: string;
  title: string;
  image: unknown;
  type: string;
  preview: string;
  unread: number;
  pinned: boolean;
  lastActivity: number;
}

// DM/1:1 conversation ids are `{otherId}+{myUserId}` (either order). Return the
// participant that isn't the current user, or null for group ids (no '+').
// The id format lives with the minter in shared/conversationId. This used to be
// a second, subtly different copy of the parse that forgot the `dm-` prefix —
// which is how the sidebar ended up titling DMs `dm-t4ECy`.
function deriveOtherUserId(
  conversationId: string,
  userId: string,
): string | null {
  return directConversationPeer(conversationId, userId);
}

// Post a membership system message (memberAdd/memberRemove/memberLeave) as the
// global user. `systemType` messages skip notifications in the engine, and the
// client renders them as a centered system line (resolving `systemParam` → a
// display name). Best-effort — a failure here must not fail the membership op.
async function postSystemMessage(
  conversationId: string,
  systemType: string,
  systemParam: string,
): Promise<void> {
  await engineConversationMessageCreate(
    {
      conversationId,
      message: { systemType, systemParam, text: "", markdown: "" },
    },
    "global",
  ).catch((err: unknown) => {
    console.error("[system-message] failed", err);
  });
}

function toMillis(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? 0 : t;
  }
  if (v instanceof Date) return v.getTime();
  return 0;
}

export const cronHandlers: WorkerHandlers<typeof cronTasks> = {
  dailyCleanup: async () => {
    // Runtime-agnostic no-op cleanup placeholder (Node previously used pgQuery,
    // which isn't available on Workers). Real cleanup can use the db surface.
    await Promise.resolve();
    console.log("[Cron] dailyCleanup ran");
  },
};
