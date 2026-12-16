// @purpose Access decision for app/api/digest, pure so it can be tested without Next. Three ways in:
// the cron's `Authorization: Bearer <CRON_SECRET>` (allowed, and sends), a `?key=<CRON_SECRET>` query
// parameter (allowed; sends only with ?send=1), or a cookie session (allowed; sends only with ?send=1,
// otherwise a browser preview). The secret is compared in constant time, and an empty CRON_SECRET
// never matches anything, so with it unset only a session gets in.
import crypto from "crypto";

export type DigestAccessInput = {
  authorization: string | null;
  keyParam: string | null;
  sendParam: string | null;
  secret: string;
  sessionAuthed: boolean;
};

/** Constant-time string equality; false on a length mismatch (timingSafeEqual throws on unequal buffers). */
function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function digestAccess({ authorization, keyParam, sendParam, secret, sessionAuthed }: DigestAccessInput): { allowed: boolean; send: boolean } {
  const isCron = !!secret && authorization != null && safeEqual(authorization, `Bearer ${secret}`);
  // ?key= puts CRON_SECRET in URLs, so in browser history, proxy and Vercel request logs. It is kept
  // because it is in use; removing it is the owner's call.
  const hasKey = !!secret && keyParam != null && safeEqual(keyParam, secret);
  const allowed = isCron || hasKey || sessionAuthed;
  // Browser hits preview by default; only the cron (or an explicit ?send=1) emails.
  const send = allowed && (isCron || sendParam === "1");
  return { allowed, send };
}
