/**
 * Prod 2026-12-18: every engine message post with another member threw
 * `Cannot read properties of undefined (reading 'replace')` in ugly-app's
 * formatString, because ugly.chat supplied no `getStrings` and the engine
 * formatted the notification text with an undefined format.
 */
import { describe, expect, it, vi } from "vitest";
import type { ConversationDeps } from "ugly-app/conversation/engine";

const captured: { deps?: ConversationDeps } = {};
vi.mock("ugly-app/conversation/engine", () => ({
  setConversationDeps: (d: ConversationDeps) => {
    captured.deps = d;
  },
  setConversationUserDeps: () => undefined,
}));
vi.mock("../../server/bots", () => ({ botUser: () => null }));
vi.mock("../../server/profiles", () => ({ resolveProfiles: () => [] }));

const { wireEngineDeps } = await import("../../server/configure");

describe("conversation engine strings", () => {
  it("supplies every format string the engine reads, for any lang", () => {
    wireEngineDeps(() => ({}) as never);
    const getStrings = captured.deps?.getStrings;
    expect(getStrings).toBeTypeOf("function");
    for (const lang of ["en", "fr", undefined as unknown as string]) {
      const s = getStrings!(lang) as Record<string, unknown>;
      expect(typeof s.notificationMessageFormat).toBe("string");
      expect(typeof s.notificationReactionFormat).toBe("string");
      expect(typeof s.emailOpenChat).toBe("string");
    }
  });

  it("formats as the engine does (printf %s)", () => {
    wireEngineDeps(() => ({}) as never);
    const s = captured.deps!.getStrings!("en") as Record<string, string>;
    const fmt = (f: string, ...a: string[]) => {
      let i = 0;
      return f.replace(/%s/g, () => a[i++] ?? "");
    };
    expect(fmt(s.notificationMessageFormat, "Coach", "Daily challenge")).toBe(
      "Coach: Daily challenge",
    );
    expect(fmt(s.notificationReactionFormat, "Ann", "👍", "hi")).toBe(
      'Ann reacted 👍 to "hi"',
    );
  });
});
