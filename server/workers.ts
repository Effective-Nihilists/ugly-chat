/**
 * Cloudflare Workers entry — built by `npm run build:workers` and uploaded by
 * Studio's `workers-deploy` step. Bundled by esbuild into `dist/worker/worker.js`.
 *
 * Uses the runtime-agnostic `createChatHandlers(getDb)` from `server/handlers.ts`
 * (shared with the Node entry) and `wireEngineDeps(getDb)` from `server/configure.ts`.
 * On Workers the db is resolved per-request via `getAppContext().typedDb`.
 */
import {
  CollectionDO,
  SessionDO,
  createWorkersApp,
  getAppContext,
} from "ugly-app/server/adapter/workers";

import { messages, requests } from "../shared/api";
import { collections } from "../shared/collections";
import { cronTasks } from "../shared/cron";
import { createChatHandlers, cronHandlers, type DbSurface } from "./handlers";
import { wireEngineDeps } from "./configure";
import { createChatReadGuard } from "./readGuard";
import { d1Migrations } from "./migrations-d1";
import { registerAppApi } from "./appApi";
import { withUserPublic } from "./userPublic";

// Owner alerts and the daily digest go to this address (ugly-app's
// getAdminEmail reads ADMIN_EMAIL). ugly.bot no longer gives apps a user's
// email, so the admin address is hard-coded here instead of looked up.
process.env.ADMIN_EMAIL ??= "justin.mann@gmail.com";

const getFullDb = () => {
  const ctx = getAppContext();
  if (!ctx.typedDb) throw new Error("[workers] typedDb not initialized");
  return ctx.typedDb;
};
const getDb = (): DbSurface => getFullDb();

const app = createWorkersApp(
  { requests, messages },
  createChatHandlers(getDb),
  // Attach the real ugly.bot-backed getter to the `userPublic` collection (the
  // shared def carries only a table-less placeholder getter).
  withUserPublic(collections),
  (cfg) => {
    cfg.setWorkers(cronTasks, cronHandlers);
    // The framework's generic reads (storeGet*, trackDoc/trackDocs) only check
    // sign-in; this limits conversations, messages and membership to members
    // and userPublic to the caller's own row. See server/readGuard.ts.
    cfg.setReadAccessGuard(createChatReadGuard(getDb));
    // Versioned D1 data migrations, applied by `/_init` after each deploy.
    // `server/migrations/*.ts` + `ugly-app migrate` is the POSTGRES path and has
    // not run since this app moved to D1; these are the D1 equivalent.
    cfg.setD1Migrations(d1Migrations);
    wireEngineDeps(getFullDb);
    // Cross-app chat API (/app/*) — authenticated by ugly.bot chat tokens.
    // `setRawRoutes` hands back a `Hono<{ Bindings: WorkersEnv }>`, but the
    // cross-app API treats bindings as a generic record (it reads app-specific
    // vars like UGLY_BOT_URL that WorkersEnv doesn't declare). Bridge the two
    // Hono binding shapes at this boundary.
    cfg.setRawRoutes((honoApp) => {
      registerAppApi(
        honoApp as unknown as Parameters<typeof registerAppApi>[0],
        getDb,
      );
    });
  },
);

export default app;
export { CollectionDO, SessionDO };
