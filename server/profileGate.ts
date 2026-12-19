/**
 * Who a chat user may see a name and picture for.
 *
 * ugly-chat's ugly.bot token is a platform token, so ugly.bot answers its
 * profile lookups for every account. Chat must therefore decide itself whose
 * profile a caller may read: themselves, and people they share a
 * conversation with. Anyone else (an id typed in by hand, or one learned
 * from an email lookup) gets no name, so an address can't be turned into a
 * stranger's name by adding the id somewhere and reading it back.
 *
 * Bots are not people and keep resolving for everyone (resolveProfiles
 * handles them before any ugly.bot call).
 */
import { collections } from "../shared/collections";
import type { DbSurface } from "./handlers";

/** Max conversation ids per `$in` query. */
const CHUNK = 200;

/**
 * The subset of `ids` whose profile `callerId` may read: the caller and
 * anyone who is a member of a conversation the caller is a member of.
 */
export async function peopleSharingAConversation(
  db: Pick<DbSurface, "getDocs">,
  callerId: string,
  ids: string[],
): Promise<Set<string>> {
  const allowed = new Set<string>([callerId]);
  const want = [...new Set(ids)].filter((id) => id && id !== callerId);
  if (want.length === 0) return allowed;
  const mine = await db.getDocs(collections.conversationUser, {
    userId: callerId,
  });
  const convIds = [
    ...new Set(mine.map((r) => r.conversationId).filter(Boolean)),
  ];
  for (let i = 0; i < convIds.length && allowed.size <= want.length; i += CHUNK) {
    const rows = await db.getDocs(collections.conversationUser, {
      conversationId: { $in: convIds.slice(i, i + CHUNK) },
      userId: { $in: want },
    });
    for (const r of rows) allowed.add(r.userId);
  }
  return allowed;
}
