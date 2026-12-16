// @purpose node:assert suite for lib/digest-auth.ts: the cron bearer is allowed and sends; a wrong
// secret (different length or same length) is denied; an empty CRON_SECRET never matches, even an
// equally empty header or key; a session previews unless ?send=1; ?key= behaves as before (allowed,
// sends only with ?send=1).
// Run: npx tsx tests/digest-auth.test.ts
import assert from "node:assert/strict";
import { digestAccess, type DigestAccessInput } from "../lib/digest-auth";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

const SECRET = "s3cret-cron-value";
const base: DigestAccessInput = { authorization: null, keyParam: null, sendParam: null, secret: SECRET, sessionAuthed: false };
const access = (over: Partial<DigestAccessInput>) => digestAccess({ ...base, ...over });

t("correct bearer → allowed and send", () => {
  assert.deepEqual(access({ authorization: `Bearer ${SECRET}` }), { allowed: true, send: true });
});

t("no credentials → denied", () => {
  assert.deepEqual(access({}), { allowed: false, send: false });
  assert.deepEqual(access({ sendParam: "1" }), { allowed: false, send: false });
});

t("wrong-length bearer → denied, no throw", () => {
  for (const h of [`Bearer ${SECRET}x`, `Bearer ${SECRET.slice(1)}`, "Bearer ", "", SECRET, `bearer ${SECRET}`.repeat(4)]) {
    assert.doesNotThrow(() => access({ authorization: h, sendParam: "1" }));
    assert.deepEqual(access({ authorization: h, sendParam: "1" }), { allowed: false, send: false }, h);
  }
});

t("same-length wrong bearer → denied", () => {
  for (let i = 0; i < SECRET.length; i++) {
    const wrong = SECRET.slice(0, i) + (SECRET[i] === "x" ? "y" : "x") + SECRET.slice(i + 1);
    assert.deepEqual(access({ authorization: `Bearer ${wrong}` }), { allowed: false, send: false }, `pos ${i}`);
  }
  assert.deepEqual(access({ authorization: `bearer ${SECRET}` }), { allowed: false, send: false });
});

t("wrong key param (any length) → denied", () => {
  assert.deepEqual(access({ keyParam: SECRET + "x", sendParam: "1" }), { allowed: false, send: false });
  assert.deepEqual(access({ keyParam: SECRET.toUpperCase(), sendParam: "1" }), { allowed: false, send: false });
  assert.deepEqual(access({ keyParam: "", sendParam: "1" }), { allowed: false, send: false });
});

t("empty secret with a matching empty header or key → denied", () => {
  assert.deepEqual(access({ secret: "", authorization: "Bearer " }), { allowed: false, send: false });
  assert.deepEqual(access({ secret: "", authorization: "Bearer ", sendParam: "1" }), { allowed: false, send: false });
  assert.deepEqual(access({ secret: "", keyParam: "" }), { allowed: false, send: false });
  assert.deepEqual(access({ secret: "", keyParam: "", sendParam: "1" }), { allowed: false, send: false });
});

t("empty secret + authed session → allowed (session still works with CRON_SECRET unset)", () => {
  assert.deepEqual(access({ secret: "", sessionAuthed: true }), { allowed: true, send: false });
  assert.deepEqual(access({ secret: "", sessionAuthed: true, sendParam: "1" }), { allowed: true, send: true });
  // An empty-secret "bearer" is not promoted to cron: no send without ?send=1.
  assert.deepEqual(access({ secret: "", sessionAuthed: true, authorization: "Bearer " }), { allowed: true, send: false });
});

t("authed session without send=1 → allowed, preview only", () => {
  assert.deepEqual(access({ sessionAuthed: true }), { allowed: true, send: false });
  assert.deepEqual(access({ sessionAuthed: true, sendParam: "0" }), { allowed: true, send: false });
  assert.deepEqual(access({ sessionAuthed: true, sendParam: "true" }), { allowed: true, send: false });
  assert.deepEqual(access({ sessionAuthed: true, sendParam: "1" }), { allowed: true, send: true });
});

t("key param → allowed; sends only with send=1, as today", () => {
  assert.deepEqual(access({ keyParam: SECRET }), { allowed: true, send: false });
  assert.deepEqual(access({ keyParam: SECRET, sendParam: "1" }), { allowed: true, send: true });
});

t("cron sends whatever ?send says", () => {
  assert.deepEqual(access({ authorization: `Bearer ${SECRET}`, sendParam: "0" }), { allowed: true, send: true });
});

t("non-ASCII secret compares by bytes", () => {
  const s = "pässwörd";
  assert.deepEqual(access({ secret: s, keyParam: s }), { allowed: true, send: false });
  // Same UTF-16 length, different UTF-8 byte length.
  assert.deepEqual(access({ secret: s, keyParam: "passwörd" }), { allowed: false, send: false });
});

console.log(`digest-auth: ${n} passed`);
