import assert from "node:assert/strict";
import test from "node:test";
import { multibaseToBytes, P256Keypair, verifySignature } from "@atproto/crypto";
import { parseCid } from "@atproto/lex-data";
import {
  COMMIT_MAC_PROFILE,
  createCommitMacHeaders,
  createRecordMacHeaders,
  decapsulate,
  formatMacRequest,
  parseMacRequest,
  parseSpaceToken,
  RECORD_MAC_PROFILE,
  RepoCommit,
  verifyCommitMac,
  verifyCredentialSig,
  verifyRecordMac,
} from "@atproto/space";
import type { AtUriString, DidString, NsidString, RecordKeyString, SpaceRefString } from "@atproto/syntax";

// Selected published worked fixtures from Nick Gerakines, "AT Protocol Spaces: A Field Guide"
// (2026-11-26 edition, Appendices F & G; cross-checked by the guide against @atproto/space and Rust atproto-crates).

const MARCUS_DID = "did:plc:ejjl2znzqp3ci25dqaslpkk2" as DidString;
const MARCUS_ATPROTO_KEY = "did:key:zQ3sha4dxQwxufYojiGeueDiyHcEFjYjPDVaNWoUD9UJbJRfG";

const RUTH_DID = "did:plc:p4256dosynj6j6tkypz2q2l3" as DidString;
const RUTH_KEM_PUB = "did:key:zDnaefddyQ4HYrC15kpiBjhAmUcmm6wVqDqNSFWatYRUiHaxy" as DidString;
const RUTH_KEM_PRIV_MULTIBASE = "z42tzGEBNL7iDdZLbfZuPyrUr8XFAsrdzhpZimyUwmHZkirZ";

const ELENA_DID = "did:plc:53ni6w7okqrxvjxezmopejoo" as DidString;

const SYNCER_CRED_1_KID = "did:key:zDnaeyJrXggfgfsMLx91wQDoHqk5rMmGtE4nkXGG3x5Xzs1rn" as DidString;
const SYNCER_EPHEMERAL_KEM = "did:key:zDnaenqFhbY4sffBMz5ZatBohkr8LNNAe1pWTmG6C88rMc477" as DidString;

const ERIN_CRED_KID = "did:key:zDnaerESMGLw8NRXkwfGkQvpQ9u2R26RMXChzjkUbp9M1K7iw" as DidString;

const SPACE_URI =
  "at:space/did:plc:ejjl2znzqp3ci25dqaslpkk2/com.example.familyUpdates/our-family" as SpaceRefString;

const POST_COLLECTION = "com.example.familyUpdates.post" as NsidString;
const POST_RKEY = "3n2gsrrwmc22p" as RecordKeyString;
const POST_CID = parseCid("bafyreiexyeo5zjfppsf2qvf7wmkwy7lf6e2k5pnzr4ll2oxibmvizimpmu");

const RSVP_COLLECTION = "community.lexicon.calendar.rsvp" as NsidString;
const RSVP1_RKEY = "3n2gtkszes22p" as RecordKeyString;
const RSVP1_CID = parseCid("bafyreiautip3hgihuw4ypueftfdiv3iyliieamu5mdv4d4duqhhyetxs7a");
const RSVP2_RKEY = "3n2gtxdkr222p" as RecordKeyString;
const RSVP2_CID = parseCid("bafyreiblr6f6oy3zi426nksahddwp4tgsfgedtqk27fyxqtav66kjvwkgu");

const SYNCER_CRED_1_JWT =
  "eyJhbGciOiJFUzI1NksiLCJ0eXAiOiJhdHByb3RvLXNwYWNlLWNyZWRlbnRpYWwrand0Iiwia2lkIjoiI2F0cHJvdG8ifQ." +
  "eyJpc3MiOiJkaWQ6cGxjOmVqamwyem56cXAzY2kyNWRxYXNscGtrMiIsInN1YiI6ImF0OnNwYWNlL2RpZDpwbGM6ZWpqbDJ6bnpxcDNjaTI1ZHFhc2xwa2syL2NvbS5leGFtcGxlLmZhbWlseVVwZGF0ZXMvb3VyLWZhbWlseSIsImNuZiI6eyJraWQiOiJkaWQ6a2V5OnpEbmFleUpyWGdnZmdmc01MeDkxd1FEb0hxazVyTW1HdEU0bmtYR0czeDVYenMxcm4ifSwiaWF0IjoxNzk0ODQzMDAxLCJleHAiOjE3OTQ4NDM2MDEsImp0aSI6IjZkM2RhYmYwODYzOWRjZjk4ZWU5ZmUyOGNmNDMxNGEzIn0." +
  "y0z7AVzg7lviXYsXY18vARsPONTG76VWoxoJJMWQaXUcaaPmi-ELKxFgo3kjlFWH6frlUd38sRbm45zxJGhjLg";

const ERIN_CRED_JWT =
  "eyJhbGciOiJFUzI1NksiLCJ0eXAiOiJhdHByb3RvLXNwYWNlLWNyZWRlbnRpYWwrand0Iiwia2lkIjoiI2F0cHJvdG8ifQ." +
  "eyJpc3MiOiJkaWQ6cGxjOmVqamwyem56cXAzY2kyNWRxYXNscGtrMiIsInN1YiI6ImF0OnNwYWNlL2RpZDpwbGM6ZWpqbDJ6bnpxcDNjaTI1ZHFhc2xwa2syL2NvbS5leGFtcGxlLmZhbWlseVVwZGF0ZXMvb3VyLWZhbWlseSIsImNuZiI6eyJraWQiOiJkaWQ6a2V5OnpEbmFlckVTTUdMdzhOUlhrd2ZHa1F2cFE5dTJSMjZSTVhDaHpqa1VicDlNMUs3aXcifSwiaWF0IjoxNzk0ODQzNDIxLCJleHAiOjE3OTQ4NDQwMjEsImp0aSI6ImE5ZWRlNjVmYjE4MWRkNDY3YTJiYjdlZjUzZGUzZGQ1In0." +
  "IzuuIf8ia3f1pWb1eHFMcT2ib5lUP5fEPXHTQsoyM5sldjGn5s8TuQJMHBKw6jzEWXPGkQaA0dhrAKam-Uv3sw";

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function toUnpaddedBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/=+$/, "");
}

function flipP256SignatureS(compactSig: Uint8Array): Uint8Array {
  assert.equal(compactSig.byteLength, 64);
  const r = Buffer.from(compactSig.subarray(0, 32));
  const s = BigInt(`0x${Buffer.from(compactSig.subarray(32, 64)).toString("hex")}`);
  const sPrime = P256_N - s;
  const sPrimeBuf = Buffer.from(sPrime.toString(16).padStart(64, "0"), "hex");
  return new Uint8Array(Buffer.concat([r, sPrimeBuf]));
}

test("Field Guide Table G.3: LtHash empty & Ruth 3-commit digests, cancellation equivalence, and reverse-order independence", () => {
  const emptyCommit = new RepoCommit().toCommit({
    space: SPACE_URI,
    repo: RUTH_DID,
    rev: "3n2gsrrwmc32p",
  });
  assert.equal(
    toHex(emptyCommit.data),
    "e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad",
  );

  // Commit 1: +post
  const repo = new RepoCommit();
  repo.add(POST_COLLECTION, POST_RKEY, POST_CID);
  const commit1 = repo.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gsrrwmc32p" });
  assert.equal(toUnpaddedBase64(commit1.data), "11GKdFSf6OpfEshR8qwODBc4TgnsttWcV/sVlUldo7w");
  assert.equal(
    toHex(commit1.data),
    "d7518a74549fe8ea5f12c851f2ac0e0c17384e09ecb6d59c57fb1595495da3bc",
  );

  // Commit 2: +RSVP1
  repo.add(RSVP_COLLECTION, RSVP1_RKEY, RSVP1_CID);
  const commit2 = repo.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gtkszes32p" });
  assert.equal(toUnpaddedBase64(commit2.data), "/SA48RWigXRyODioVTDgAI4L/xhBodK94P7Cusxye9Q");
  assert.equal(
    toHex(commit2.data),
    "fd2038f115a28174723838a85530e0008e0bff1841a1d2bde0fec2bacc727bd4",
  );

  // Commit 3: -RSVP1, +RSVP2
  repo.remove(RSVP_COLLECTION, RSVP1_RKEY, RSVP1_CID);
  const cancelledToCommit1 = repo.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gsrrwmc32p" });
  assert.equal(toHex(cancelledToCommit1.data), toHex(commit1.data), "removing RSVP1 cancels back to Commit 1");

  repo.add(RSVP_COLLECTION, RSVP2_RKEY, RSVP2_CID);
  const commit3 = repo.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gtxdkr232p" });
  assert.equal(toUnpaddedBase64(commit3.data), "eVD7vKgDQrLKfOvN3VZJHYX0HGz158ocKa5oRd3kaYw");
  assert.equal(
    toHex(commit3.data),
    "7950fbbca80342b2ca7cebcddd56491d85f41c6cf5e7ca1c29ae6845dde4698c",
  );

  // Cancellation equivalence: adding post + RSVP2 directly equals Commit 3
  const direct = new RepoCommit();
  direct.add(POST_COLLECTION, POST_RKEY, POST_CID);
  direct.add(RSVP_COLLECTION, RSVP2_RKEY, RSVP2_CID);
  assert.equal(
    toHex(direct.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gtxdkr232p" }).data),
    toHex(commit3.data),
  );

  // Order independence: adding RSVP2 BEFORE post (reverse order) equals Commit 3
  const reversed = new RepoCommit();
  reversed.add(RSVP_COLLECTION, RSVP2_RKEY, RSVP2_CID);
  reversed.add(POST_COLLECTION, POST_RKEY, POST_CID);
  assert.equal(
    toHex(reversed.toCommit({ space: SPACE_URI, repo: RUTH_DID, rev: "3n2gtxdkr232p" }).data),
    toHex(commit3.data),
  );
});

test("Field Guide Table G.6: HPKE secret export and Commit/Record RFC 9421 MAC fixtures + negative cases", async () => {
  // Decode multibase P-256 private key (multicodec 0x1306 -> unsigned varint [0x86, 0x26] + 32-byte scalar)
  const rawMulticodec = multibaseToBytes(RUTH_KEM_PRIV_MULTIBASE);
  assert.equal(rawMulticodec.byteLength, 34);
  assert.equal(rawMulticodec[0], 0x86);
  assert.equal(rawMulticodec[1], 0x26);
  const ruthKem = await P256Keypair.import(rawMulticodec.subarray(2));
  assert.equal(ruthKem.did(), RUTH_KEM_PUB);

  // HPKE key-schedule export (HMAC key)
  const sharedSecret = decapsulate(ruthKem, SYNCER_EPHEMERAL_KEM);
  assert.equal(
    toHex(sharedSecret),
    "96523627ef6c8bc21ab2ba80b70ed2e4e119317353195d4a2934bb2acd3f2f10",
  );

  // Commit MAC request profile + exact headers & signature for Ruth Commit 3
  const commitAcceptSig = formatMacRequest(COMMIT_MAC_PROFILE, SYNCER_EPHEMERAL_KEM);
  const commitMacReq = parseMacRequest(commitAcceptSig, COMMIT_MAC_PROFILE);
  assert.ok(commitMacReq);
  assert.equal(commitMacReq.keyShare, SYNCER_EPHEMERAL_KEM);

  const commit3 = {
    ver: 1 as const,
    space: SPACE_URI,
    repo: RUTH_DID,
    rev: "3n2gtxdkr232p",
    data: new Uint8Array(Buffer.from("7950fbbca80342b2ca7cebcddd56491d85f41c6cf5e7ca1c29ae6845dde4698c", "hex")),
  };
  const { headers: commitHeaders } = createCommitMacHeaders(commit3, { ...commitMacReq, sharedSecret });
  assert.equal(
    commitHeaders.signature,
    `${commitMacReq.label}=:qcuN1a76R+6Aq9Drm6C0aSYroDZp08eeMcArYT+vd/M=:`,
  );
  assert.equal(
    commitHeaders["signature-input"],
    `${commitMacReq.label}=("atproto-space-commit";sf);keyid="${SYNCER_EPHEMERAL_KEM}";tag="${COMMIT_MAC_PROFILE}"`,
  );
  assert.ok(commitHeaders["atproto-space-commit"].includes(`rev="${commit3.rev}"`));
  verifyCommitMac(commit3, { keyShare: SYNCER_EPHEMERAL_KEM, sharedSecret, headers: new Headers(commitHeaders) });

  // Negative Commit MAC cases: tampered rev or wrong keyShare must reject
  assert.throws(() =>
    verifyCommitMac(
      { ...commit3, rev: "3n2gtkszes32p" },
      { keyShare: SYNCER_EPHEMERAL_KEM, sharedSecret, headers: new Headers(commitHeaders) },
    ),
  );
  assert.throws(() =>
    verifyCommitMac(commit3, { keyShare: RUTH_KEM_PUB, sharedSecret, headers: new Headers(commitHeaders) }),
  );

  // Record MAC request profile + exact headers & signature for Ruth RSVP2
  const recordAcceptSig = formatMacRequest(RECORD_MAC_PROFILE, SYNCER_EPHEMERAL_KEM);
  const recordMacReq = parseMacRequest(recordAcceptSig, RECORD_MAC_PROFILE);
  assert.ok(recordMacReq);
  assert.equal(recordMacReq.keyShare, SYNCER_EPHEMERAL_KEM);

  const rsvp2Uri = `${SPACE_URI}/${RUTH_DID}/${RSVP_COLLECTION}/${RSVP2_RKEY}` as AtUriString;
  const { headers: recordHeaders } = createRecordMacHeaders(rsvp2Uri, RSVP2_CID, {
    ...recordMacReq,
    sharedSecret,
  });
  assert.equal(
    recordHeaders.signature,
    `${recordMacReq.label}=:bR41y+7bxRG0QywwNj6jb+fsh70sdOMUi0tmN9OsRRw=:`,
  );
  assert.equal(
    recordHeaders["signature-input"],
    `${recordMacReq.label}=("atproto-space-record";sf);keyid="${SYNCER_EPHEMERAL_KEM}";tag="${RECORD_MAC_PROFILE}"`,
  );
  assert.ok(recordHeaders["atproto-space-record"].includes(`cid="${RSVP2_CID.toString()}"`));
  verifyRecordMac(rsvp2Uri, RSVP2_CID, {
    keyShare: SYNCER_EPHEMERAL_KEM,
    sharedSecret,
    headers: new Headers(recordHeaders),
  });

  // Negative Record MAC cases: tampered CID or wrong keyShare must reject
  assert.throws(() =>
    verifyRecordMac(rsvp2Uri, RSVP1_CID, {
      keyShare: SYNCER_EPHEMERAL_KEM,
      sharedSecret,
      headers: new Headers(recordHeaders),
    }),
  );
  assert.throws(() =>
    verifyRecordMac(rsvp2Uri, RSVP2_CID, {
      keyShare: RUTH_KEM_PUB,
      sharedSecret,
      headers: new Headers(recordHeaders),
    }),
  );
});

test("Field Guide Appendix G Tokens + Tables G.7/G.8: Space Credential JWTs, audience-bound PoP signatures, and high-S P-256 acceptance", async () => {
  // Verify Syncer credential #1 JWT claims and ES256K signature against Marcus #atproto
  const syncerParsed = parseSpaceToken("credential", SYNCER_CRED_1_JWT);
  assert.equal(syncerParsed.header.alg, "ES256K");
  assert.equal(syncerParsed.header.typ, "atproto-space-credential+jwt");
  assert.equal(syncerParsed.header.kid, "#atproto");
  assert.equal(syncerParsed.payload.iss, MARCUS_DID);
  assert.equal(syncerParsed.payload.sub, SPACE_URI);
  assert.equal(syncerParsed.payload.cnf.kid, SYNCER_CRED_1_KID);
  assert.equal(syncerParsed.payload.iat, 1794843001);
  assert.equal(syncerParsed.payload.exp, 1794843601);
  assert.equal(syncerParsed.payload.jti, "6d3dabf08639dcf98ee9fe28cf4314a3");
  assert.equal(
    await verifySignature(MARCUS_ATPROTO_KEY, syncerParsed.signingInput, syncerParsed.sig, {
      jwtAlg: syncerParsed.header.alg,
    }),
    true,
  );

  // Verify Erin's (did:web:erin.example) credential JWT claims and ES256K signature against Marcus #atproto
  const erinParsed = parseSpaceToken("credential", ERIN_CRED_JWT);
  assert.equal(erinParsed.header.alg, "ES256K");
  assert.equal(erinParsed.payload.iss, MARCUS_DID);
  assert.equal(erinParsed.payload.sub, SPACE_URI);
  assert.equal(erinParsed.payload.cnf.kid, ERIN_CRED_KID);
  assert.equal(erinParsed.payload.iat, 1794843421);
  assert.equal(erinParsed.payload.exp, 1794844021);
  assert.equal(erinParsed.payload.jti, "a9ede65fb181dd467a2bb7ef53de3dd5");
  assert.equal(
    await verifySignature(MARCUS_ATPROTO_KEY, erinParsed.signingInput, erinParsed.sig, {
      jwtAlg: erinParsed.header.alg,
    }),
    true,
  );

  const makePopHeaders = (jwt: string, audience: DidString, sigB64: string) => ({
    authorization: `Atproto-Space-Credential ${jwt}`,
    "atproto-space-audience": audience,
    "signature-input": 'sig=("authorization" "atproto-space-audience");tag="atproto-space-credential"',
    signature: `sig=:${sigB64}:`,
  });

  // Table G.7: Syncer credential #1 audience-bound PoP signatures (Marcus, Ruth, Elena)
  const syncerAudiences: ReadonlyArray<readonly [DidString, string]> = [
    [MARCUS_DID, "LwMAnDlLz8tSqIYx4l95CnFiycN4FY8e+DhgHy55waJFVxtZtTmf55bC1bl3UA6CTPPEDvqOQRvYk2FNWG1hyg=="],
    [RUTH_DID, "aJSLd/+RWTwSPbsM8ZKMIWXqkzDTt67Lnbi0AaFcax8M0owwTdDkpiRPA+I84/7BkhcI7Ls/5YbZmRHgd0CZTg=="],
    [ELENA_DID, "Q/Ya6HSYi45IB5C1Of0GGLVVUAflbUmE033JyiRxNZgn0nf0rEC5IJe30snJsRUSa85igHDoeBdLhJutfXLV6A=="],
  ];
  for (const [audience, sigB64] of syncerAudiences) {
    await verifyCredentialSig(makePopHeaders(SYNCER_CRED_1_JWT, audience, sigB64), SYNCER_CRED_1_KID);
  }

  // Table G.8: Erin's audience-bound PoP signature for Marcus
  const erinMarcusSigB64 = "QVs7ToEXTf7SUsuiF0mE9umJtzgctST1uId3TajXZyEqG7/mccBw3Ys04UEJuH2ofMCzsSKTxpicDm91/x3uFA==";
  await verifyCredentialSig(makePopHeaders(ERIN_CRED_JWT, MARCUS_DID, erinMarcusSigB64), ERIN_CRED_KID);

  // Negative cases: cross-audience swap and wrong cnf.kid must reject
  await assert.rejects(
    verifyCredentialSig(makePopHeaders(SYNCER_CRED_1_JWT, RUTH_DID, syncerAudiences[0]![1]), SYNCER_CRED_1_KID),
    /invalid HTTP message signature/,
  );
  await assert.rejects(
    verifyCredentialSig(makePopHeaders(SYNCER_CRED_1_JWT, MARCUS_DID, syncerAudiences[0]![1]), ERIN_CRED_KID),
    /invalid HTTP message signature/,
  );

  // Ch. 5.5 High-S P-256 ECDSA acceptance on a real published worked fixture
  const rawSig = new Uint8Array(Buffer.from(syncerAudiences[0]![1], "base64"));
  const origS = BigInt(`0x${Buffer.from(rawSig.subarray(32, 64)).toString("hex")}`);
  const flipped = flipP256SignatureS(rawSig);
  const highSSig = origS > P256_N / 2n ? rawSig : flipped;
  const lowSSig = origS > P256_N / 2n ? flipped : rawSig;
  assert.ok(BigInt(`0x${Buffer.from(highSSig.subarray(32, 64)).toString("hex")}`) > P256_N / 2n);
  assert.ok(BigInt(`0x${Buffer.from(lowSSig.subarray(32, 64)).toString("hex")}`) <= P256_N / 2n);

  await verifyCredentialSig(
    makePopHeaders(SYNCER_CRED_1_JWT, MARCUS_DID, Buffer.from(lowSSig).toString("base64")),
    SYNCER_CRED_1_KID,
  );
  await verifyCredentialSig(
    makePopHeaders(SYNCER_CRED_1_JWT, MARCUS_DID, Buffer.from(highSSig).toString("base64")),
    SYNCER_CRED_1_KID,
  );
});
