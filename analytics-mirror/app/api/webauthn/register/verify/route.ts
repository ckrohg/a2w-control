// @purpose WebAuthn registration — step 2: verify the attestation and persist the new
// credential. Gated (authed owner only). Binds to the challenge cookie set by step 1;
// requireUserVerification is false so a device without a biometric/PIN prompt can still
// enrol (the auth step likewise stays lenient). On success saves the credential's public
// key + counter + transports keyed by its base64url id. Malformed/oversized bodies get a
// 400/413, verification errors stay generic, and every exit after reading the challenge clears it.
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { verifyRegistrationResponse } from "@simplewebauthn/server";
import { isAuthed } from "@/lib/auth";
import { RP_ID, ORIGIN, saveCredential } from "@/lib/webauthn";
import { readRegistrationBody } from "@/lib/login-input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Same options as the challenge cookie set in ../options, with maxAge 0 to delete it.
function done(res: NextResponse): NextResponse {
  res.cookies.set("webauthn_chal", "", {
    httpOnly: true, sameSite: "strict", secure: true, path: "/", maxAge: 0,
  });
  return res;
}

export async function POST(req: Request) {
  if (!isAuthed()) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const expectedChallenge = cookies().get("webauthn_chal")?.value;
  if (!expectedChallenge) {
    return done(NextResponse.json({ error: "no challenge" }, { status: 400 }));
  }
  const body = await readRegistrationBody(req);
  if (!body.ok) {
    return done(NextResponse.json({ error: body.error }, { status: body.status }));
  }
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: false,
    });
  } catch {
    // The library's messages quote the challenge, origin and other request values — never echo them.
    return done(NextResponse.json({ error: "verification failed" }, { status: 400 }));
  }
  if (!v.verified || !v.registrationInfo) {
    return done(NextResponse.json({ error: "verification failed" }, { status: 400 }));
  }
  const { credential } = v.registrationInfo;
  await saveCredential({
    id: credential.id,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: credential.transports,
    label: body.label,
  });
  return done(NextResponse.json({ ok: true }));
}
