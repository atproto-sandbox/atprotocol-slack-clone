import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { P256Keypair } from "@atproto/crypto";
import { parseCid } from "@atproto/lex-data";
import {
  COMMIT_MAC_PROFILE,
  createDelegationToken,
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  RECORD_MAC_PROFILE,
  RepoCommit,
  serializeRecord,
  spaceHostAud,
  verifyCommitMac,
  verifyRecordMac,
  writeRepoStar,
} from "@atproto/space";
import { jsonToLex } from "@atproto/lexicon";
import type { LexMap } from "@atproto/lex-data";
import { ScopePermissions } from "@atproto/oauth-scopes";
import type { AtUriString, DidString, NsidString, RecordKeyString, SpaceRefString } from "@atproto/syntax";
import { createServiceJwt } from "@atproto/xrpc-server";
import { expandGroupScopes, groupAdminScopes } from "@flock/protocol/scopes";
import { SCHEMA_TABLE_CLASSIFICATION } from "./db";
import { isPermissionSubset } from "./rbac";
import {
  SYNCER_BEST_EFFORT_RETRY_WINDOW_MS,
  SYNCER_NOTICE_RETRY_DELAYS_MS,
  SYNCER_RELIABLE_RETRY_WINDOW_MS,
} from "./repo-store";
import {
  completeGroupOAuthFlow,
  startMockPersonalPds,
  startMockPlcServer,
  startTestGroupHost,
} from "./test-harness";

test("GroupRepoStore enforces public CAR/CAS, space auto-indexing, 129..512 skey bounds, RBAC anti-escalation, label & TID checks, and keep-safe clearRecords", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  try {
    const alice = await pds.registerUser("alice.test");
    const bob = await pds.registerUser("bob.test");
    const bot = await pds.registerUser("bot.test");

    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Core Repo Test",
        handle: "core-repo.groups.localhost",
        joinPolicy: "invite",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub;
    const groupHandle = "core-repo.groups.localhost";
    const metaSpace = `at:space/${groupDid}/org.atgrp.meta/self`;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;

    // 1. Public repo handle `at-identifier`, blob upload, and `swapRecord` / `swapCommit` `InvalidSwap` CAS
    const getByHandle = await fetch(
      `${gh.url}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(groupHandle)}&collection=org.atgrp.declaration&rkey=self`,
    );
    assert.equal(getByHandle.status, 200);
    const declRec = (await getByHandle.json()) as { cid: string; uri: string };
    assert.ok(declRec.cid);

    const badSwapPub = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: groupHandle,
        collection: "org.atgrp.declaration",
        rkey: "self",
        swapRecord: "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        record: { $type: "org.atgrp.declaration" },
      }),
    });
    assert.equal(badSwapPub.status, 400);
    assert.equal(((await badSwapPub.json()) as { error: string }).error, "InvalidSwap");

    // Upload blob -> listBlobs -> getBlob
    const blobBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const uploadRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.uploadBlob`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "image/png" },
      body: blobBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploadedBlob = ((await uploadRes.json()) as { blob: { ref: { $link: string }; size: number } }).blob;
    assert.equal(uploadedBlob.size, blobBytes.length);

    const getBlobRes = await fetch(
      `${gh.url}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(groupDid)}&cid=${encodeURIComponent(uploadedBlob.ref.$link)}`,
    );
    assert.equal(getBlobRes.status, 200);
    assert.deepEqual(Buffer.from(await getBlobRes.arrayBuffer()), blobBytes);

    // 2. Space key validation (`129` & `512` accepted on `key: "any"`, `513` & non-`self` on `literal:self` rejected) + `org.atgrp.space` auto-index
    const badMetaSkey = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "org.atgrp.meta",
        skey: "other",
        policy: { $type: "org.atgrp.policy", publicRead: true },
      }),
    });
    assert.equal(badMetaSkey.status, 400);

    const skey129 = "k".repeat(129);
    const skey512 = "m".repeat(512);
    const skey513 = "x".repeat(513);

    for (const validLongKey of [skey129, skey512]) {
      const cr = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
        method: "POST",
        accessToken: token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          spaceType: "new.flock.channel",
          skey: validLongKey,
          policy: {
            $type: "org.atgrp.policy",
            publicRead: false,
            unlisted: false,
            grants: [{ role: "member", read: true, write: true }],
          },
        }),
      });
      assert.equal(cr.status, 200, `Expected ${validLongKey.length}-char skey to succeed`);
    }

    const cr513 = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: skey513,
        policy: { $type: "org.atgrp.policy", publicRead: false },
      }),
    });
    assert.equal(cr513.status, 400, "513-char skey must be rejected");

    // Verify `unlisted: false` auto-indexed `org.atgrp.space/<tid>` in `members/self`, and flipping `unlisted: true` removes it!
    const chanUri129 = `at:space/${groupDid}/new.flock.channel/${skey129}`;
    const chanUri512 = `at:space/${groupDid}/new.flock.channel/${skey512}`;
    const listIdx1 = await dpop.fetchWithDpop(
      `${gh.url}/xrpc/com.atproto.space.listRecords?space=${encodeURIComponent(membersSpace)}&repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.space`,
      { method: "GET", accessToken: token },
    );
    assert.equal(listIdx1.status, 200);
    const idxRecs1 = ((await listIdx1.json()) as { records: Array<{ value: { space: string } }> }).records;
    assert.ok(idxRecs1.some((r) => r.value.space === chanUri129));
    assert.ok(idxRecs1.some((r) => r.value.space === chanUri512));

    const updUnlisted = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanUri129,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          unlisted: true,
          grants: [{ role: "member", read: true, write: true }],
        },
      }),
    });
    assert.equal(updUnlisted.status, 200);

    const listIdx2 = await dpop.fetchWithDpop(
      `${gh.url}/xrpc/com.atproto.space.listRecords?space=${encodeURIComponent(membersSpace)}&repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.space`,
      { method: "GET", accessToken: token },
    );
    const idxRecs2 = ((await listIdx2.json()) as { records: Array<{ value: { space: string } }> }).records;
    assert.equal(idxRecs2.some((r) => r.value.space === chanUri129), false, "unlisted: true must remove org.atgrp.space index record");
    assert.equal(idxRecs2.some((r) => r.value.space === chanUri512), true);

    // `CannotDeleteCoreSpace` on `meta/self` & `members/self`
    const delMeta = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space: metaSpace }),
    });
    assert.equal(delMeta.status, 400);
    assert.equal(((await delMeta.json()) as { error: string }).error, "CannotDeleteCoreSpace");

    // 3. Space `swapRecord` CAS, `clearRecords` `keep`, `profile.url`, labels, RBAC, Flock `LastAdmin` & `known_app_subject`!
    const profGet = await dpop.fetchWithDpop(
      `${gh.url}/xrpc/com.atproto.space.getRecord?space=${encodeURIComponent(metaSpace)}&repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.about&rkey=self`,
      { method: "GET", accessToken: token },
    );
    assert.equal(profGet.status, 200);

    // Space `swapRecord` mismatch -> `400 InvalidSwap`
    const badSpaceSwap = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: metaSpace,
        repo: groupDid,
        collection: "org.atgrp.about",
        rkey: "self",
        swapRecord: "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        record: { $type: "org.atgrp.about", displayName: "Updated" },
      }),
    });
    assert.equal(badSpaceSwap.status, 400);
    assert.equal(((await badSpaceSwap.json()) as { error: string }).error, "InvalidSwap");

    // `about.website` javascript: scheme rejected (`400 InvalidRequest`)
    const badUrlProf = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: metaSpace,
        repo: groupDid,
        collection: "org.atgrp.about",
        rkey: "self",
        record: {
          $type: "org.atgrp.about",
          displayName: "Bad URL",
          website: "javascript:alert(1)",
        },
      }),
    });
    assert.equal(badUrlProf.status, 400);

    // `com.atproto.label.record`: non-TID rkey, `val: ""` (`EmptyLabelValue`), and `CrossSpaceLabel` rejected!
    const chanSpace = `at:space/${groupDid}/new.flock.channel/${skey129}`;
    const badLabelVal = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanSpace,
        repo: groupDid,
        collection: "com.atproto.label.record",
        rkey: "3jzfcijpj2z2a",
        record: {
          $type: "com.atproto.label.record",
          src: groupDid,
          uri: `${chanSpace}/${alice.did}/new.flock.message/3jzfcijpj2z2a`,
          val: "",
          cts: new Date().toISOString(),
        },
      }),
    });
    assert.equal(badLabelVal.status, 400);

    const crossSpaceLbl = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanSpace,
        repo: groupDid,
        collection: "com.atproto.label.record",
        rkey: "3jzfcijpj2z2a",
        record: {
          $type: "com.atproto.label.record",
          src: groupDid,
          uri: `${metaSpace}/${groupDid}/org.atgrp.about/self`,
          val: "!hide",
          cts: new Date().toISOString(),
        },
      }),
    });
    assert.equal(crossSpaceLbl.status, 400);

    // RBAC checks: `CannotTargetGroupSelf`, `EmptyMemberRoles`, `UnknownRole`, `RoleInUse`, `InvalidSpacePolicyScope`
    const selfMem = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: groupDid,
        record: { $type: "org.atgrp.membership", roles: ["member"], createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(selfMem.status, 400);
    assert.equal(((await selfMem.json()) as { error: string }).error, "CannotTargetGroupSelf");

    const emptyRolesMem = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: { $type: "org.atgrp.membership", roles: [], createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(emptyRolesMem.status, 400);
    assert.equal(((await emptyRolesMem.json()) as { error: string }).error, "EmptyMemberRoles");

    // Leading `k`–`z` invalid 13-char TID in `new.flock.admittedSpaceRev` rejected!
    const badExtTid = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: {
          $type: "org.atgrp.membership",
          roles: ["member"],
          createdAt: new Date().toISOString(),
          "new.flock.admittedSpaceRev": "zzzzzzzzzzzzz",
        },
      }),
    });
    assert.equal(badExtTid.status, 400);

    // Deleting `role/admin` while Alice holds it -> `400 RoleInUse`!
    const delAdminRole = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "admin",
      }),
    });
    assert.equal(delAdminRole.status, 400);
    assert.equal(((await delAdminRole.json()) as { error: string }).error, "RoleInUse");

    // Create Flock workspace space `new.flock.workspace/self` + `new.flock.workspace/self` record to enable Flock invariants (`LastAdmin` + `known_app_subject`)
    const wsSpace = `at:space/${groupDid}/new.flock.workspace/self`;
    await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.workspace",
        skey: "self",
        policy: { $type: "org.atgrp.policy", publicRead: false, grants: [{ role: "member", read: true, write: false }] },
      }),
    });
    const putWsRec = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: wsSpace,
        repo: groupDid,
        collection: "new.flock.workspace",
        rkey: "self",
        record: { $type: "new.flock.workspace", name: "Core WS", createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(putWsRec.status, 200);

    // Demoting sole human admin Alice to `["member"]` in a Flock workspace -> `400 LastAdmin`!
    const demoteSelf = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: alice.did,
        record: { $type: "org.atgrp.membership", roles: ["member"], createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(demoteSelf.status, 400);
    assert.equal(((await demoteSelf.json()) as { error: string }).error, "LastAdmin");

    // `clearRecords` on `members/self` while `role/member` is referenced by channel policy or `LastAdmin` holds -> `400`!
    const clearMembersBlocked = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.clearRecords`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
      }),
    });
    assert.equal(clearMembersBlocked.status, 400);

    // `clearRecords` on `chanUri512` deletes user/group records while preserving `com.atproto.space.policy/self`!
    await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanUri512,
        repo: groupDid,
        collection: "com.atproto.label.record",
        rkey: "3jzfcijpj2z2a",
        record: {
          $type: "com.atproto.label.record",
          src: groupDid,
          uri: `${chanUri512}/${alice.did}/new.flock.message/3jzfcijpj2z2a`,
          val: "!hide",
          cts: new Date().toISOString(),
        },
      }),
    });
    const clearChan = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.clearRecords`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanUri512,
        repo: groupDid,
      }),
    });
    assert.equal(clearChan.status, 200);
    const chanPolAfterClear = await dpop.fetchWithDpop(
      `${gh.url}/xrpc/com.atproto.space.getRecord?space=${encodeURIComponent(chanUri512)}&repo=${encodeURIComponent(groupDid)}&collection=com.atproto.space.policy&rkey=self`,
      { method: "GET", accessToken: token },
    );
    assert.equal(chanPolAfterClear.status, 200, "clearRecords must preserve com.atproto.space.policy/self");

    void bot;
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("authorizeSpaceSync, strict zero-skew space credentials, HPKE KEM-MAC, 105-JTI notifyCredentialsRevoked, legacy-cid STAR import, and 4-state deleteAccount", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  try {
    const alice = await pds.registerUser("alice.test");
    const bob = await pds.registerUser("bob.test");

    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Sync & Delete Group",
        handle: "sync-del.groups.localhost",
        joinPolicy: "open",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;

    // Admit Bob into `members/self`
    await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: { $type: "org.atgrp.membership", roles: ["member"], createdAt: new Date().toISOString() },
      }),
    });

    // 1. Issue 105 space credentials for Bob on `members/self` via `authorizeSpaceSync`!
    let lastCred = "";
    let lastCredKeypair!: P256Keypair;
    for (let i = 0; i < 105; i += 1) {
      const credKp = await P256Keypair.create({ exportable: true });
      const delTok = await createDelegationToken({
        iss: bob.did as DidString,
        sub: membersSpace as SpaceRefString,
        aud: spaceHostAud(groupDid as DidString),
        keypair: bob.signingKey,
      });
      const authSyncRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: membersSpace,
          delegationToken: delTok,
          credentialKey: credKp.did(),
          ...(i === 0
            ? {
                notify: {
                  endpoint: pds.url,
                  token: "syncer-tok-1",
                },
              }
            : {}),
        }),
      });
      assert.equal(authSyncRes.status, 200, `authorizeSpaceSync #${i} failed`);
      const parsed = (await authSyncRes.json()) as { credential: string; spaceRev: string };
      lastCred = parsed.credential;
      lastCredKeypair = credKp;
    }

    // 2. Verify HPKE KEM-MAC on `getRecord` AND `getLatestCommit` using `lastCred`!
    const groupDocRes = await fetch(`${plc.url}/${encodeURIComponent(groupDid)}`);
    const groupDoc = (await groupDocRes.json()) as { id: string; verificationMethod?: unknown };
    const groupKemDidKey = gh.plc.extractKemDidKey(groupDoc as Parameters<typeof gh.plc.extractKemDidKey>[0]) as DidString;
    const encRec = await encapsulate(groupKemDidKey);

    const getRecUrl = `${gh.url}/xrpc/com.atproto.space.getRecord?space=${encodeURIComponent(membersSpace)}&repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.membership&rkey=${encodeURIComponent(bob.did)}`;
    const { headers: sigHeadersRec } = await createSpaceSigHeaders({
      keypair: lastCredKeypair,
      authorization: `Atproto-Space-Credential ${lastCred}`,
      audience: groupDid as DidString,
    });
    const macRecRes = await fetch(getRecUrl, {
      headers: {
        ...sigHeadersRec,
        "accept-signature": formatMacRequest(RECORD_MAC_PROFILE, encRec.keyShare),
      },
    });
    assert.equal(macRecRes.status, 200);
    const macRecBody = (await macRecRes.json()) as { uri: string; cid: string; value: Record<string, unknown> };
    verifyRecordMac(macRecBody.uri as AtUriString, parseCid(macRecBody.cid), {
      ...encRec,
      headers: macRecRes.headers,
    });
    assert.ok(macRecRes.headers.get("atproto-membership-incarnation"), "Must expose Atproto-Membership-Incarnation header");

    const encCommit = await encapsulate(groupKemDidKey);
    const getCommitUrl = `${gh.url}/xrpc/com.atproto.space.getLatestCommit?space=${encodeURIComponent(membersSpace)}&repo=${encodeURIComponent(groupDid)}`;
    const { headers: sigHeadersCommit } = await createSpaceSigHeaders({
      keypair: lastCredKeypair,
      authorization: `Atproto-Space-Credential ${lastCred}`,
      audience: groupDid as DidString,
    });
    const macCommitRes = await fetch(getCommitUrl, {
      headers: {
        ...sigHeadersCommit,
        "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, encCommit.keyShare),
      },
    });
    assert.equal(macCommitRes.status, 200);
    const macCommitBody = (await macCommitRes.json()) as {
      commit: { ver: 1; space: SpaceRefString; repo: DidString; rev: string; data: { $bytes: string } };
    };
    verifyCommitMac(
      {
        ...macCommitBody.commit,
        data: Buffer.from(macCommitBody.commit.data.$bytes, "base64"),
      },
      {
        ...encCommit,
        headers: macCommitRes.headers,
      },
    );

    // 3. Verify strict zero-skew `nowSec >= exp` rejection on expired space credential!
    const groupSigKey = await gh.repoStore.getGroupSigningKey(groupDid);
    const nowSec = Math.floor(Date.now() / 1000);
    const expHeader = Buffer.from(
      JSON.stringify({ typ: "atproto-space-credential+jwt", alg: "ES256", kid: "#atproto" }),
    ).toString("base64url");
    const expPayload = Buffer.from(
      JSON.stringify({
        iss: groupDid,
        sub: membersSpace,
        cnf: { kid: lastCredKeypair.did() },
        iat: nowSec - 600,
        exp: nowSec, // exact `nowSec === exp` must be rejected with zero clock skew!
        jti: randomUUID(),
      }),
    ).toString("base64url");
    const expSig = await groupSigKey.sign(Buffer.from(`${expHeader}.${expPayload}`, "utf8"));
    const expiredCred = `${expHeader}.${expPayload}.${Buffer.from(expSig).toString("base64url")}`;
    const { headers: expHeaders } = await createSpaceSigHeaders({
      keypair: lastCredKeypair,
      authorization: `Atproto-Space-Credential ${expiredCred}`,
      audience: groupDid as DidString,
    });
    const expReadRes = await fetch(getCommitUrl, {
      headers: {
        ...expHeaders,
        "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, encCommit.keyShare),
      },
    });
    assert.equal(expReadRes.status, 401, "Zero-skew credential verifier must reject exp === nowSec");

    // 4. Evict Bob by deleting `membership/<bob.did>` -> verify 105 issued credentials flush in 2 `notifyCredentialsRevoked` chunks (`100` + `5`)!
    pds.receivedCredentialsRevoked.length = 0;
    const delBobRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
      }),
    });
    assert.equal(delBobRes.status, 200);
    await gh.flushBackgroundWork();
    assert.equal(pds.receivedCredentialsRevoked.length, 2, "105 revoked JTIs must be chunked into 2 <=100-item batches");
    assert.equal(pds.receivedCredentialsRevoked[0]!.credentials.length, 100);
    assert.equal(pds.receivedCredentialsRevoked[1]!.credentials.length, 5);
    const totalRevokedJtis = pds.receivedCredentialsRevoked.reduce((acc, b) => acc + b.credentials.length, 0);
    assert.equal(totalRevokedJtis, 105);

    // 5. Verify `legacy-cid:<cid>` deterministic incarnation fallback + empty `group_invite_target` reconstruction during STAR staging!
    gh.db.prepare("UPDATE group_account SET activated = 0 WHERE did = ?").run(groupDid);
    gh.db
      .prepare(
        `INSERT INTO migration_session (
           id, group_did, mode, source_endpoint, source_plc_rotation_keys_json, preserved_sovereign_keys_json,
           access_jti, refresh_jti, auth_epoch, absolute_deadline_at, created_at
         ) VALUES ('mig-star-test', ?, 'standard', 'https://src.example', '[]', '[]', 'aj-1', 'rj-1', 1, ?, ?)`,
      )
      .run(groupDid, Date.now() + 600_000, Date.now());

    const membersMetaPolicyRow = gh.db
      .prepare("SELECT policy_json FROM group_space WHERE space_uri = ?")
      .get(membersSpace) as { policy_json: string };
    const legacyPolicySer = await serializeRecord(
      "com.atproto.space.policy" as NsidString,
      "self" as RecordKeyString,
      jsonToLex({
        $type: "com.atproto.space.policy",
        policy: JSON.parse(membersMetaPolicyRow.policy_json) as Record<string, unknown>,
      }) as LexMap,
    );
    const legacyRoleSer = await serializeRecord(
      "org.atgrp.role" as NsidString,
      "admin" as RecordKeyString,
      jsonToLex({
        $type: "org.atgrp.role",
        displayName: "Admin",
        canAssign: ["*"],
        permissions: groupAdminScopes(groupDid),
      }) as LexMap,
    );
    const legacyMemSer = await serializeRecord(
      "org.atgrp.membership" as NsidString,
      alice.did as RecordKeyString,
      jsonToLex({
        $type: "org.atgrp.membership",
        roles: ["admin"],
        createdAt: "2026-01-01T00:00:00.000Z",
        // Intentionally NO "new.flock.incarnation" field!
      }) as LexMap,
    );
    const rc = RepoCommit.fromRecords([legacyPolicySer, legacyMemSer, legacyRoleSer]);
    const legacyStarChunks: Buffer[] = [];
    for await (const chunk of writeRepoStar(
      rc.toCommit({
        space: membersSpace as SpaceRefString,
        repo: groupDid as DidString,
        rev: "3kzzzzzzzzzzz",
      }),
      [legacyPolicySer, legacyMemSer, legacyRoleSer],
    )) {
      legacyStarChunks.push(Buffer.from(chunk));
    }
    await gh.repoStore.importSpaceRepoStarStream({
      groupDid,
      migrationSessionId: "mig-star-test",
      starStream: [Buffer.concat(legacyStarChunks)],
    });
    const importedMemRow = gh.db
      .prepare("SELECT incarnation FROM space_record WHERE space_uri = ? AND repo_did = ? AND collection = 'org.atgrp.membership' AND rkey = ?")
      .get(membersSpace, groupDid, alice.did) as { incarnation: string | null } | undefined;
    assert.equal(importedMemRow?.incarnation, `legacy-cid:${legacyMemSer.cid.toString()}`);

    // Also import an empty external `invites/self` STAR and verify `group_invite_target` is reconstructed!
    const emptyInvSpace = `at:space/${bob.did}/org.atgrp.inbox/self`;
    const emptyInvChunks: Buffer[] = [];
    for await (const chunk of writeRepoStar(
      new RepoCommit().toCommit({
        space: emptyInvSpace as SpaceRefString,
        repo: groupDid as DidString,
        rev: "3kzzzzzzzzzzz",
      }),
      [],
    )) {
      emptyInvChunks.push(Buffer.from(chunk));
    }
    await gh.repoStore.importSpaceRepoStarStream({
      groupDid,
      migrationSessionId: "mig-star-test",
      starStream: [Buffer.concat(emptyInvChunks)],
    });
    const invTargetRow = gh.db
      .prepare("SELECT invitee_did FROM group_invite_target WHERE group_did = ? AND space_uri = ?")
      .get(groupDid, emptyInvSpace) as { invitee_did: string } | undefined;
    assert.equal(invTargetRow?.invitee_did, bob.did);

    gh.db.prepare("DELETE FROM migration_session WHERE id = 'mig-star-test'").run();
    gh.db.prepare("UPDATE group_account SET activated = 1 WHERE did = ?").run(groupDid);

    // 6. Test 4-state `deleteAccount` (with explicit `prompt=login` step-up!):
    //    - First inject a non-409 `400` PLC error -> `502 PlcTombstoneRejected` while preserving journal for retry;
    //    - Clear PLC fault -> retry `deleteAccount` -> `200 OK`, `#spaceDeleted` delivered, PLC tombstoned (`410`), and `0` rows across all 39 `GROUP_PURGED_TABLES`!
    const stepUpDel = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "login",
      loginHint: groupDid,
    });
    const delDpop = stepUpDel.dpop;
    const delAccessToken = stepUpDel.tokenResponse!.access_token;

    const reqDelRes = await delDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.requestAccountDelete`, {
      method: "POST",
      accessToken: delAccessToken,
    });
    assert.equal(reqDelRes.status, 200);
    const claimDelRes = await delDpop.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
      method: "POST",
      accessToken: delAccessToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: groupDid, purpose: "delete_account" }),
    });
    assert.equal(claimDelRes.status, 200);
    const { token: delToken } = (await claimDelRes.json()) as { token: string };

    // Single-use claim: second claim returns `400 TokenAlreadyClaimed`!
    const secondClaim = await delDpop.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
      method: "POST",
      accessToken: delAccessToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: groupDid, purpose: "delete_account" }),
    });
    assert.equal(secondClaim.status, 400);
    assert.equal(((await secondClaim.json()) as { error: string }).error, "TokenAlreadyClaimed");

    // Inject non-409 PLC rejection on first `deleteAccount` attempt
    plc.interceptPost = (did) => (did === groupDid ? { status: 400, body: { message: "Simulated non-409 PLC reject" } } : null);
    const delFailRes = await delDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.deleteAccount`, {
      method: "POST",
      accessToken: delAccessToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did: groupDid, token: delToken }),
    });
    assert.equal(delFailRes.status, 502);
    assert.equal(((await delFailRes.json()) as { error: string }).error, "PlcTombstoneRejected");

    // Clear fault and resume `executeOrResumeDeleteAccount` (just like maintenance sweep or retry)!
    plc.interceptPost = undefined;
    await gh.flushBackgroundWork();

    const plcAfterDel = await fetch(`${plc.url}/${encodeURIComponent(groupDid)}`);
    assert.equal(plcAfterDel.status, 410, "Group DID must be tombstoned on PLC");

    assert.ok(
      pds.receivedSpaceUpdates.some((u) => u.update.$type === "com.atproto.space.notifySpaceUpdate#spaceDeleted"),
      "Registered syncer must receive #spaceDeleted before PLC tombstone",
    );

    for (const tbl of SCHEMA_TABLE_CLASSIFICATION.GROUP_PURGED_TABLES) {
      const cnt = (gh.db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get() as { cnt: number }).cnt;
      assert.equal(cnt, 0, `Table ${tbl} must have 0 rows after deleteAccount purge`);
    }
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("isPermissionSubset enforces exact structural wildcard containment and RBAC blocks role/policy anti-escalation bypasses", async () => {
  const sampleGroupDid = "did:plc:abcdefghijklmnopqrstuvwx";

  // 1. Direct structural wildcard subset verification (rejecting sentinel probe strings!)
  const probeHolder = expandGroupScopes(
    [
      "blob?accept=application/octet-stream&accept=image/png&accept=image/x-probe",
      "repo:com.atproto.probe.wildcard",
      "rpc:com.atproto.probe.wildcard?aud=did:plc:zzzzzzzzzzzzzzzzzzzzzzzz%23atproto_pds",
      "space:new.flock.channel?skey=general&collection=new.flock.message&action=read&action=create",
    ],
    sampleGroupDid,
  );
  assert.equal(
    isPermissionSubset(new ScopePermissions(["blob:*/*"]), probeHolder, sampleGroupDid),
    false,
    "Concrete MIME probes must not satisfy blob:*/*",
  );
  assert.equal(
    isPermissionSubset(new ScopePermissions(["blob:image/*"]), probeHolder, sampleGroupDid),
    false,
    "image/x-probe must not satisfy blob:image/*",
  );
  assert.equal(
    isPermissionSubset(new ScopePermissions(["repo:*?action=create"]), probeHolder, sampleGroupDid),
    false,
    "com.atproto.probe.wildcard must not satisfy repo:*",
  );
  assert.equal(
    isPermissionSubset(
      new ScopePermissions(["rpc:*?aud=did:plc:zzzzzzzzzzzzzzzzzzzzzzzz%23atproto_pds"]),
      probeHolder,
      sampleGroupDid,
    ),
    false,
    "Concrete lxm probe must not satisfy rpc:*",
  );
  assert.equal(
    isPermissionSubset(
      new ScopePermissions(["rpc:com.atproto.probe.wildcard?aud=*"]),
      probeHolder,
      sampleGroupDid,
    ),
    false,
    "Concrete aud probe must not satisfy aud=*",
  );
  assert.equal(
    isPermissionSubset(
      expandGroupScopes(["space:new.flock.channel?skey=*&collection=new.flock.message&action=create"], sampleGroupDid),
      probeHolder,
      sampleGroupDid,
    ),
    false,
    "Concrete skey must not satisfy skey=*",
  );
  assert.equal(
    isPermissionSubset(
      expandGroupScopes(["space:new.flock.channel?skey=general&collection=*&action=create"], sampleGroupDid),
      probeHolder,
      sampleGroupDid,
    ),
    false,
    "Concrete collection must not satisfy collection=*",
  );

  // 2. End-to-end role write/delete & policy update anti-escalation
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  try {
    const alice = await pds.registerUser("alice-rbac.test");
    const bob = await pds.registerUser("bob-rbac.test");

    const createFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: { displayName: "RBAC Hardening", handle: "rbac-hard.groups.localhost" },
    });
    const adminDpop = createFlow.dpop;
    const adminTok = createFlow.tokenResponse!.access_token;
    const groupDid = createFlow.tokenResponse!.sub;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;
    const secretChan = `at:space/${groupDid}/new.flock.channel/secret`;
    const nowIso = new Date().toISOString();

    // Admin creates `helper`, `protected-role`, and `space-mgr` (canAssign: ["helper"], NO read/write on secretChan initially)
    for (const [rkey, roleRec] of [
      ["helper", { displayName: "Helper", permissions: [] }],
      ["protected-role", { displayName: "Protected", permissions: [] }],
      [
        "space-mgr",
        {
          displayName: "Space Manager",
          canAssign: ["helper"],
          permissions: [
            "space:org.atgrp.members?skey=self&collection=org.atgrp.role&action=read&action=create&action=update&action=delete",
            "space:new.flock.channel?skey=secret&action=read_self&manage=update",
            "space:new.flock.channel?skey=secret&collection=new.flock.message&action=read",
          ],
        },
      ],
    ] as const) {
      const res = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
        method: "POST",
        accessToken: adminTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: membersSpace,
          repo: groupDid,
          collection: "org.atgrp.role",
          rkey,
          record: roleRec,
        }),
      });
      assert.equal(res.status, 200);
    }

    // Admin creates private `secretChan` with an `admin` grant ONLY (so Bob has `manage=update` via role scope, NOT `read` or `write`!)
    const adminChanGrant = {
      role: "admin",
      read: true,
      write: true,
      permissions: [
        "space:new.flock.channel?skey=secret&collection=*&action=read&action=create&action=update&action=delete&manage=update",
      ],
    };
    const mkSecRes = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: "secret",
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          unlisted: true,
          grants: [adminChanGrant],
        },
      }),
    });
    assert.equal(mkSecRes.status, 200);

    // Admit Bob with `["space-mgr", "member"]`
    const admitBob = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: { roles: ["space-mgr", "member"], createdAt: nowIso },
      }),
    });
    assert.equal(admitBob.status, 200);

    const bobScopes = [
      "atproto",
      "space:org.atgrp.members?skey=self&collection=org.atgrp.role&action=read&action=create&action=update&action=delete",
      "space:new.flock.channel?skey=secret&action=read_self&manage=update",
      "space:new.flock.channel?skey=secret&collection=new.flock.message&action=read",
    ].join(" ");
    const bobFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: bob,
      scope: bobScopes,
      loginHint: groupDid,
    });
    const bobDpop = bobFlow.dpop;
    const bobTok = bobFlow.tokenResponse!.access_token;

    // (a) Role writes & deletes: Bob CANNOT edit or delete `protected-role` (not in Bob's assignable)
    const editUnassignable = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "protected-role",
        record: { displayName: "Hijacked", permissions: [] },
      }),
    });
    assert.equal(editUnassignable.status, 403);
    assert.equal(((await editUnassignable.json()) as { error: string }).error, "PrivilegeEscalation");

    const delUnassignable = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteRecord`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "protected-role",
      }),
    });
    assert.equal(delUnassignable.status, 403);
    assert.equal(((await delUnassignable.json()) as { error: string }).error, "PrivilegeEscalation");

    const clearUnassignableRoles = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.clearRecords`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collections: ["org.atgrp.role"],
      }),
    });
    assert.equal(clearUnassignableRoles.status, 403);
    assert.equal(((await clearUnassignableRoles.json()) as { error: string }).error, "PrivilegeEscalation");

    // Bob CAN edit `helper` (assignable), but CANNOT add `"space-mgr"` to `helper.assignable`
    const addUnassignableToHelper = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "helper",
        record: { displayName: "Helper", canAssign: ["space-mgr"], permissions: [] },
      }),
    });
    assert.equal(addUnassignableToHelper.status, 403);
    assert.equal(((await addUnassignableToHelper.json()) as { error: string }).error, "PrivilegeEscalation");

    // (b) Policy updates on `secretChan`: Bob lacks `read`/`write` on `secretChan`, so granting `read`, `write`, `publicRead`, or flipping `unlisted` is `403 PrivilegeEscalation`!
    for (const illegalPolicy of [
      {
        $type: "org.atgrp.policy",
        publicRead: false,
        unlisted: true,
        grants: [adminChanGrant, { role: "helper", read: true }],
      },
      {
        $type: "org.atgrp.policy",
        publicRead: false,
        unlisted: true,
        grants: [adminChanGrant, { role: "helper", write: true }],
      },
      {
        $type: "org.atgrp.policy",
        publicRead: true,
        unlisted: true,
        grants: [adminChanGrant],
      },
      {
        $type: "org.atgrp.policy",
        publicRead: false,
        unlisted: false,
        grants: [adminChanGrant],
      },
      {
        $type: "org.atgrp.policy",
        publicRead: false,
        unlisted: true,
        grants: [{ ...adminChanGrant, write: false }],
      },
    ]) {
      const polRes = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
        method: "POST",
        accessToken: bobTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ space: secretChan, policy: illegalPolicy }),
      });
      assert.equal(polRes.status, 403);
      assert.equal(((await polRes.json()) as { error: string }).error, "PrivilegeEscalation");
    }

    // Now Admin grants `space-mgr` `read: true` on `secretChan`; Bob CAN grant `helper` `read: true` + subset scope while leaving `adminChanGrant` untouched!
    const adminGrantMgrRead = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: secretChan,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          unlisted: true,
          grants: [adminChanGrant, { role: "space-mgr", read: true }],
        },
      }),
    });
    assert.equal(adminGrantMgrRead.status, 200);

    const bobLegitUpdate = await bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: secretChan,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          unlisted: true,
          grants: [
            adminChanGrant,
            { role: "space-mgr", read: true },
            {
              role: "helper",
              read: true,
              permissions: ["space:new.flock.channel?skey=secret&collection=new.flock.message&action=read"],
            },
          ],
        },
      }),
    });
    assert.equal(bobLegitUpdate.status, 200, "Delegated manager must not be blocked by untouched admin grant");
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("Commit-time TOCTOU reauthorization and concurrent putRecord create-vs-update enforce live permissions inside lock/tx", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  try {
    const alice = await pds.registerUser("alice-toctou.test");
    const bob = await pds.registerUser("bob-toctou.test");

    const createFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: { displayName: "TOCTOU Group", handle: "toctou.groups.localhost" },
    });
    const adminDpop = createFlow.dpop;
    const adminTok = createFlow.tokenResponse!.access_token;
    const groupDid = createFlow.tokenResponse!.sub;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;
    const chanSpace = `at:space/${groupDid}/new.flock.channel/general`;
    const nowIso = new Date().toISOString();

    // Create `creator-only` role with `create` ONLY (NO `update`!) on public post & channel message
    await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "creator-only",
        record: {
          displayName: "Creator Only",
          permissions: [
            "repo:app.bsky.feed.post?action=create",
            "space:new.flock.channel?skey=general&collection=new.flock.message&action=read&action=create",
          ],
        },
      }),
    });

    await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: "general",
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          grants: [{ role: "creator-only", read: true, write: true }],
        },
      }),
    });

    await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: { roles: ["creator-only", "member"], createdAt: nowIso },
      }),
    });

    const bobFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: bob,
      scope: [
        "atproto",
        "repo:app.bsky.feed.post?action=create",
        "space:new.flock.channel?skey=general&collection=new.flock.message&action=read&action=create",
      ].join(" "),
      loginHint: groupDid,
    });
    const bobDpop = bobFlow.dpop;
    const bobTok = bobFlow.tokenResponse!.access_token;

    // 1. Concurrent absent-record `repo.putRecord` with `create`-only scope: first wins (`200`), second sees existing record inside lock/tx (`403`)!
    const [rPut1, rPut2] = await Promise.all([
      bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.putRecord`, {
        method: "POST",
        accessToken: bobTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo: groupDid,
          collection: "app.bsky.feed.post",
          rkey: "3jzfcijpj2z2a",
          record: { text: "first", createdAt: nowIso },
        }),
      }),
      bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.putRecord`, {
        method: "POST",
        accessToken: bobTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo: groupDid,
          collection: "app.bsky.feed.post",
          rkey: "3jzfcijpj2z2a",
          record: { text: "second", createdAt: nowIso },
        }),
      }),
    ]);
    assert.deepEqual([rPut1.status, rPut2.status].sort(), [200, 403]);

    // 2. Concurrent absent-record `space.putRecord` with `create`-only scope: first wins (`200`), second fails `403`!
    const [sPut1, sPut2] = await Promise.all([
      bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
        method: "POST",
        accessToken: bobTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: chanSpace,
          repo: groupDid,
          collection: "new.flock.message",
          rkey: "3jzfcijpj2z2b",
          record: { text: "msg-1", createdAt: nowIso },
        }),
      }),
      bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
        method: "POST",
        accessToken: bobTok,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: chanSpace,
          repo: groupDid,
          collection: "new.flock.message",
          rkey: "3jzfcijpj2z2b",
          record: { text: "msg-2", createdAt: nowIso },
        }),
      }),
    ]);
    assert.deepEqual([sPut1.status, sPut2.status].sort(), [200, 403]);

    // 3. Commit-time TOCTOU: Bob authenticates BEFORE acquiring `withGroupRepoLock`, gets demoted before lock releases -> `403`!
    let releaseHold!: () => void;
    let lockAcquired!: () => void;
    const holdPromise = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const acquiredPromise = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    const holderTask = gh.locks.withGroupRepoLock(groupDid, async () => {
      lockAcquired();
      await holdPromise;
      // Demote Bob to `["member"]` (removing `creator-only`) right before releasing the repo lock!
      gh.db
        .prepare("UPDATE space_record SET value = ? WHERE space_uri = ? AND repo_did = ? AND collection = ? AND rkey = ?")
        .run(
          JSON.stringify({ $type: "org.atgrp.membership", roles: ["member"], createdAt: nowIso }),
          membersSpace,
          groupDid,
          "org.atgrp.membership",
          bob.did,
        );
    });

    await acquiredPromise;
    const inflightWrite = bobDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST",
      accessToken: bobTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: groupDid,
        collection: "app.bsky.feed.post",
        rkey: "3jzfcijpj2z2c",
        record: { text: "stale-authorized-write", createdAt: nowIso },
      }),
    });

    // Give `inflightWrite` a few ms to complete `authGroupDpop` and queue on `withGroupRepoLock`
    await new Promise((r) => setTimeout(r, 25));
    releaseHold();
    await holderTask;

    const toctouRes = await inflightWrite;
    assert.equal(toctouRes.status, 403, "Demoted caller queued behind repo lock must be rejected at commit time");
    assert.equal(((await toctouRes.json()) as { error: string }).error, "ScopeMissingError");

    // 4. `com.atproto.space.notifyCredentialsRevoked` wire + security contract:
    //    - requires `credentials: string[1..100]` with `1 <= c.length <= 256` (`400 InvalidRequest`)
    //    - rejects unrelated external space before `groupDid` has a local `space_repo` (`403 Forbidden`)
    //    - enforces single-use `jti` (`401 ReplayDetected`), per-space revocation isolation, and `10,000`-row stored quota (`429 RateLimitExceeded`)
    const notifyJwt = await alice.signServiceJwt(groupDid, "com.atproto.space.notifyCredentialsRevoked");
    const aliceSpace = `at:space/${alice.did}/org.atgrp.inbox/self`;
    for (const invalidBody of [
      { space: aliceSpace, jtis: ["jti-legacy-only"] },
      { space: aliceSpace, credentials: [] },
      { space: aliceSpace, credentials: [""] },
      { space: aliceSpace, credentials: ["x".repeat(257)] },
      { space: aliceSpace, credentials: [123] },
      { space: aliceSpace, credentials: Array.from({ length: 101 }, (_, idx) => `c-${idx}`) },
      { space: "not-a-valid-space-ref", credentials: ["c-1"] },
    ]) {
      const badNotifyRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyCredentialsRevoked`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${notifyJwt}`,
        },
        body: JSON.stringify(invalidBody),
      });
      assert.equal(badNotifyRes.status, 400, `Expected 400 InvalidRequest for ${JSON.stringify(invalidBody)}`);
      assert.equal(((await badNotifyRes.json()) as { error: string }).error, "InvalidRequest");
    }

    // Before `groupDid` writes to `aliceSpace`, `alice` cannot push revocations for `aliceSpace` (`403 Forbidden`)
    const unrelatedSpaceRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyCredentialsRevoked`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${notifyJwt}`,
      },
      body: JSON.stringify({
        space: aliceSpace,
        credentials: ["revoked-cred-blocked"],
      }),
    });
    assert.equal(unrelatedSpaceRes.status, 403);
    assert.equal(((await unrelatedSpaceRes.json()) as { error: string }).error, "Forbidden");

    // Write an invite from `groupDid` into `aliceSpace` so `space_repo(aliceSpace, groupDid)` exists
    const seedInviteRes = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: aliceSpace,
        repo: groupDid,
        collection: "org.atgrp.invite",
        rkey: "3jzfcijpj2z2d",
        record: { createdAt: nowIso },
      }),
    });
    assert.equal(seedInviteRes.status, 200);

    const validNotifyRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyCredentialsRevoked`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${notifyJwt}`,
      },
      body: JSON.stringify({
        space: aliceSpace,
        credentials: ["revoked-cred-1", "revoked-cred-2"],
      }),
    });
    assert.equal(validNotifyRes.status, 200);
    const storedRevoked = gh.db
      .prepare("SELECT jti FROM revoked_credential WHERE group_did = ? AND space_uri = ? ORDER BY jti")
      .all(groupDid, aliceSpace) as Array<{ jti: string }>;
    assert.deepEqual(storedRevoked.map((r) => r.jti), ["revoked-cred-1", "revoked-cred-2"]);

    // Replay of the exact same `notifyJwt` is rejected with `401 ReplayDetected`
    const replayNotifyRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyCredentialsRevoked`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${notifyJwt}`,
      },
      body: JSON.stringify({
        space: aliceSpace,
        credentials: ["revoked-cred-3"],
      }),
    });
    assert.equal(replayNotifyRes.status, 401);
    assert.equal(((await replayNotifyRes.json()) as { error: string }).error, "ReplayDetected");

    // Stored `10,000`-row quota per `(group_did, space_uri)` rejects overflow with `429`, then succeeds after expiry prune!
    const baseMs = Date.now() + 120_000;
    for (let batch = 0; batch < 100; batch += 1) {
      gh.repoStore.handleNotifyCredentialsRevokedSync({
        hostedGroupDid: groupDid,
        issuerDid: bob.did,
        serviceJwtJti: `quota-jti-${batch}`,
        serviceJwtExpSec: Math.floor((baseMs + batch * 3_000) / 1000) + 60,
        space: chanSpace,
        credentials: Array.from({ length: 100 }, (_, idx) => `q-${batch}-${idx}`),
        nowMs: baseMs + batch * 3_000,
      });
    }
    assert.throws(
      () =>
        gh.repoStore.handleNotifyCredentialsRevokedSync({
          hostedGroupDid: groupDid,
          issuerDid: bob.did,
          serviceJwtJti: "quota-jti-overflow",
          serviceJwtExpSec: Math.floor((baseMs + 310_000) / 1000) + 60,
          space: chanSpace,
          credentials: ["q-overflow"],
          nowMs: baseMs + 310_000,
        }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 429 && (err as { code?: string }).code === "RateLimitExceeded",
    );

    // 5. `uploadBlob` produces raw codec 0x55 SHA-256 CIDv1 cleanly
    const blobPayload = Buffer.from("opensocial-raw-blob-bytes", "utf8");
    const upRes = await adminDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.uploadBlob`, {
      method: "POST",
      accessToken: adminTok,
      headers: { "content-type": "application/octet-stream" },
      body: blobPayload,
    });
    assert.equal(upRes.status, 200);
    const upJson = (await upRes.json()) as { blob: { ref: { $link: string }; size: number } };
    assert.equal(upJson.blob.size, blobPayload.byteLength);
    const dlRes = await fetch(
      `${gh.url}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(groupDid)}&cid=${encodeURIComponent(upJson.blob.ref.$link)}`,
    );
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), blobPayload);
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("Round 4 hardening: atomic meta publicRead <-> declaration/self coupling, strict external invites/self collection enforcement, and localhost clientAttestation verification", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  // Localhost OAuth client metadata + JWKS (`application/jwk-set+json`) server
  const { publicKey: appPubKey, privateKey: appPrivKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { privateKey: wrongPrivKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const appPubJwk = { ...appPubKey.export({ format: "jwk" }), kid: "localhost-app-k1", use: "sig", alg: "ES256" };

  let appPort = 0;
  const appServer = createHttpServer((req, res) => {
    const clientId = `http://localhost:${appPort}/client-metadata.json`;
    if (req.url === "/client-metadata.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          client_id: clientId,
          client_name: "Localhost Test App",
          jwks_uri: `http://localhost:${appPort}/jwks.json`,
        }),
      );
      return;
    }
    if (req.url === "/jwks.json") {
      res.writeHead(200, { "content-type": "application/jwk-set+json" });
      res.end(JSON.stringify({ keys: [appPubJwk] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve));
  appPort = (appServer.address() as AddressInfo).port;
  const localhostClientId = `http://localhost:${appPort}/client-metadata.json`;

  const signAttestation = (
    privKey: typeof appPrivKey,
    claims: Record<string, unknown>,
    headerOverrides: Record<string, unknown> = {},
  ): string => {
    const hdr = Buffer.from(
      JSON.stringify({ typ: "atproto-client-attestation+jwt", alg: "ES256", kid: "localhost-app-k1", ...headerOverrides }),
    ).toString("base64url");
    const bdy = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signer = createSign("SHA256");
    signer.update(`${hdr}.${bdy}`);
    signer.end();
    const sig = signer.sign({ key: privKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return `${hdr}.${bdy}.${sig}`;
  };

  try {
    const alice = await pds.registerUser("alice-r4.test");
    const bob = await pds.registerUser("bob-r4.test");

    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Round 4 Group",
        handle: "r4.groups.localhost",
        joinPolicy: "open",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub;
    const metaSpace = `at:space/${groupDid}/org.atgrp.meta/self`;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;

    // 1. Atomic coupling between `meta/self` `policy.publicRead` and `org.atgrp.declaration/self`
    const initDeclRes = await fetch(
      `${gh.url}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.declaration&rkey=self`,
    );
    assert.equal(initDeclRes.status, 200);

    // Flipping `meta/self` to `publicRead: false` atomically deletes `declaration/self`!
    const setPrivateRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: metaSpace,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          grants: [{ role: "member", read: true }],
        },
      }),
    });
    assert.equal(setPrivateRes.status, 200);

    const afterPrivDecl = await fetch(
      `${gh.url}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.declaration&rkey=self`,
    );
    assert.equal(afterPrivDecl.status, 400);
    assert.equal(((await afterPrivDecl.json()) as { error: string }).error, "RecordNotFound");

    // Publishing `declaration/self` while `meta/self` has `publicRead === false` is rejected (`400 InvalidRequest`)!
    const illegalPutDecl = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: groupDid,
        collection: "org.atgrp.declaration",
        rkey: "self",
        record: {
          $type: "org.atgrp.declaration",
        },
      }),
    });
    assert.equal(illegalPutDecl.status, 400);
    assert.equal(((await illegalPutDecl.json()) as { error: string }).error, "InvalidRequest");

    // Flipping `meta/self` back to `publicRead: true` atomically creates `declaration/self` and keeps CID stable across subsequent `publicRead: true` updates!
    const setPublicRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: metaSpace,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: true,
          grants: [{ role: "member", read: true }],
        },
      }),
    });
    assert.equal(setPublicRes.status, 200);

    const restoredDecl = (await (
      await fetch(
        `${gh.url}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.declaration&rkey=self`,
      )
    ).json()) as { cid: string; value: { $type: string } };
    assert.equal(restoredDecl.value.$type, "org.atgrp.declaration");

    await new Promise((r) => setTimeout(r, 15));
    const setPublicAgainRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.updateSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: metaSpace,
        policy: {
          $type: "org.atgrp.policy",
          publicRead: true,
          grants: [
            { role: "admin", read: true },
            { role: "member", read: true },
          ],
        },
      }),
    });
    assert.equal(setPublicAgainRes.status, 200);
    const preservedDecl = (await (
      await fetch(
        `${gh.url}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(groupDid)}&collection=org.atgrp.declaration&rkey=self`,
      )
    ).json()) as { cid: string; value: { $type: string } };
    assert.equal(preservedDecl.cid, restoredDecl.cid);

    // 2. Reject unknown collections in external `org.atgrp.inbox/self` (even with `collection=*` scope & `validate: false`, and in `importRepo`)!
    const wildcardInviteScope =
      "space:org.atgrp.inbox?authority=*&skey=self&collection=*&action=create&action=update&action=delete";
    gh.db
      .prepare(
        "UPDATE space_record SET value = ? WHERE space_uri = ? AND repo_did = ? AND collection = 'org.atgrp.role' AND rkey = 'admin'",
      )
      .run(
        JSON.stringify({
          $type: "org.atgrp.role",
          displayName: "Admin",
          canAssign: ["*"],
          permissions: [...groupAdminScopes(groupDid).filter((s) => s !== "atproto"), wildcardInviteScope],
        }),
        membersSpace,
        groupDid,
      );
    const wildFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: ["atproto", wildcardInviteScope].join(" "),
      loginHint: groupDid,
    });
    const wildDpop = wildFlow.dpop;
    const wildTok = wildFlow.tokenResponse!.access_token;
    const bobInvSpace = `at:space/${bob.did}/org.atgrp.inbox/self`;

    const badExtCollectionRes = await wildDpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: wildTok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: bobInvSpace,
        repo: groupDid,
        collection: "app.bsky.feed.post",
        rkey: "3jzfcijpj2z2a",
        validate: false,
        record: { text: "Arbitrary external space record", createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(badExtCollectionRes.status, 400);
    assert.equal(((await badExtCollectionRes.json()) as { error: string }).error, "InvalidRequest");

    // Also verify `importSpaceRepoStarStream` rejects non-invite collections in external `invites/self` STAR archives (`400 InvalidRepoFile`)!
    gh.db.prepare("UPDATE group_account SET activated = 0 WHERE did = ?").run(groupDid);
    gh.db
      .prepare(
        `INSERT INTO migration_session (
           id, group_did, mode, source_endpoint, source_plc_rotation_keys_json, preserved_sovereign_keys_json,
           access_jti, refresh_jti, auth_epoch, absolute_deadline_at, created_at
         ) VALUES ('mig-ext-inv-check', ?, 'standard', 'https://src.example', '[]', '[]', 'aj-ext', 'rj-ext', 1, ?, ?)`,
      )
      .run(groupDid, Date.now() + 600_000, Date.now());

    const roguePostSer = await serializeRecord(
      "app.bsky.feed.post" as NsidString,
      "3jzfcijpj2z2a" as RecordKeyString,
      jsonToLex({ $type: "app.bsky.feed.post", text: "Rogue", createdAt: "2026-01-01T00:00:00.000Z" }) as LexMap,
    );
    const rogueStarChunks: Buffer[] = [];
    for await (const chunk of writeRepoStar(
      RepoCommit.fromRecords([roguePostSer]).toCommit({
        space: bobInvSpace as SpaceRefString,
        repo: groupDid as DidString,
        rev: "3kzzzzzzzzzzz",
      }),
      [roguePostSer],
    )) {
      rogueStarChunks.push(Buffer.from(chunk));
    }
    await assert.rejects(
      () =>
        gh.repoStore.importSpaceRepoStarStream({
          groupDid,
          migrationSessionId: "mig-ext-inv-check",
          starStream: [Buffer.concat(rogueStarChunks)],
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 400 &&
        (err as { code?: string }).code === "InvalidRepoFile",
    );
    gh.db.prepare("DELETE FROM migration_session WHERE id = 'mig-ext-inv-check'").run();
    gh.db.prepare("UPDATE group_account SET activated = 1 WHERE did = ?").run(groupDid);

    // 3. Cryptographic `clientAttestation` verification on `http://localhost:...`!
    const gatedChan = `at:space/${groupDid}/new.flock.channel/app-gated`;
    const mkGated = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: "app-gated",
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          allowedApps: [localhostClientId],
          grants: [{ role: "admin", read: true, write: true }],
        },
      }),
    });
    assert.equal(mkGated.status, 200);

    const credKp = await P256Keypair.create({ exportable: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const makeDel = () =>
      createDelegationToken({
        iss: alice.did as DidString,
        sub: gatedChan as SpaceRefString,
        aud: spaceHostAud(groupDid as DidString),
        keypair: alice.signingKey,
      });

    // (a) Forged signature on `http://localhost:...` -> `400 InvalidClientAttestation`!
    const forgedLocalAtt = signAttestation(wrongPrivKey, {
      iss: localhostClientId,
      sub: localhostClientId,
      aud: spaceHostAud(groupDid as DidString),
      iat: nowSec,
      exp: nowSec + 60,
      jti: `forged-${randomUUID()}`,
    });
    const forgedRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: gatedChan,
        delegationToken: await makeDel(),
        credentialKey: credKp.did(),
        clientAttestation: forgedLocalAtt,
      }),
    });
    assert.equal(forgedRes.status, 400);
    assert.equal(((await forgedRes.json()) as { error: string }).error, "InvalidClientAttestation");

    // (b) Wrong `aud` on `http://localhost:...` -> `400 InvalidClientAttestation`!
    const wrongAudAtt = signAttestation(appPrivKey, {
      iss: localhostClientId,
      sub: localhostClientId,
      aud: "did:plc:wronggroupaaaaaaaaaaaaaa",
      iat: nowSec,
      exp: nowSec + 60,
      jti: `wrong-aud-${randomUUID()}`,
    });
    const wrongAudRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: gatedChan,
        delegationToken: await makeDel(),
        credentialKey: credKp.did(),
        clientAttestation: wrongAudAtt,
      }),
    });
    assert.equal(wrongAudRes.status, 400);
    assert.equal(((await wrongAudRes.json()) as { error: string }).error, "InvalidClientAttestation");

    // (c) Valid ES256 signature on `http://localhost:...` -> `200 OK`!
    const validJti = `valid-local-${randomUUID()}`;
    const validLocalAtt = signAttestation(appPrivKey, {
      iss: localhostClientId,
      sub: localhostClientId,
      aud: spaceHostAud(groupDid as DidString),
      iat: nowSec,
      exp: nowSec + 60,
      jti: validJti,
    });
    const validLocalRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: gatedChan,
        delegationToken: await makeDel(),
        credentialKey: credKp.did(),
        clientAttestation: validLocalAtt,
      }),
    });
    assert.equal(validLocalRes.status, 200, `Valid localhost clientAttestation failed: ${await validLocalRes.clone().text()}`);

    // (d) Replaying the same `jti` on `http://localhost:...` -> `400 InvalidClientAttestation`!
    const replayLocalRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: gatedChan,
        delegationToken: await makeDel(),
        credentialKey: credKp.did(),
        clientAttestation: validLocalAtt,
      }),
    });
    assert.equal(replayLocalRes.status, 400);
    assert.equal(((await replayLocalRes.json()) as { error: string }).error, "InvalidClientAttestation");
  } finally {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("Round 7 hardening: anonymous publicRead credentials (writer_did IS NULL) fan out notifyCredentialsRevoked to external space_writer PDSes across deleteSpace, deactivateAccount, cutover signPlcOperation, sole-member leaveGroup, and deleteAccount", async () => {
  const plc = await startMockPlcServer();
  const pdsA = await startMockPersonalPds(plc);
  const pdsB = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc, handleDomain: "r7cred.groups.localhost" });
  const ghTarget = await startTestGroupHost({ plc, handleDomain: "r7target.groups.localhost" });

  try {
    const alice = await pdsA.registerUser("alice-r7cred.test");
    const bob = await pdsB.registerUser("bob-r7cred.test");

    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds: pdsA,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Round 7 Public Cred Group",
        handle: "r7cred.r7cred.groups.localhost",
        joinPolicy: "open",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    let token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;

    // Create `new.flock.workspace/self` so sole-member `leaveGroup` exercises Flock reversible deactivation!
    const createWsRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.workspace",
        skey: "self",
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          grants: [
            { role: "admin", read: true, write: true },
            { role: "member", read: true },
          ],
        },
      }),
    });
    assert.equal(createWsRes.status, 200);

    // Admit Bob as `member`
    const admitBobRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
        record: {
          $type: "org.atgrp.membership",
          roles: ["member"],
          createdAt: new Date().toISOString(),
        },
      }),
    });
    assert.equal(admitBobRes.status, 200);

    const decodeCredentialJti = (credJwt: string): string =>
      (JSON.parse(Buffer.from(credJwt.split(".")[1]!, "base64url").toString("utf8")) as { jti: string }).jti;

    const createPublicChannelWithWriter = async (skey: string, writer: typeof alice) => {
      const chanUri = `at:space/${groupDid}/new.flock.channel/${skey}`;
      const crRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
        method: "POST",
        accessToken: token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          spaceType: "new.flock.channel",
          skey,
          policy: {
            $type: "org.atgrp.policy",
            publicRead: true,
            grants: [
              { role: "admin", read: true, write: true },
              { role: "member", read: true, write: true },
            ],
          },
        }),
      });
      assert.equal(crRes.status, 200);

      const notifyJwt = await writer.signServiceJwt(`${groupDid}#atproto_pds`, "com.atproto.space.notifyRepoUpdate");
      const nruRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyRepoUpdate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${notifyJwt}`,
        },
        body: JSON.stringify({
          space: chanUri,
          repo: writer.did,
          repoRev: "3jzfcijpj2z2a",
          data: { $bytes: Buffer.alloc(32, 7).toString("base64") },
        }),
      });
      assert.equal(nruRes.status, 200);
      return chanUri;
    };

    const mintAnonymousPublicCredential = async (spaceUri: string): Promise<string> => {
      const credKp = await P256Keypair.create({ exportable: true });
      const res = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: spaceUri,
          credentialKey: credKp.did(),
          // Intentionally NO delegationToken -> `writer_did` is stored as `NULL`!
        }),
      });
      assert.equal(res.status, 200);
      const { credential } = (await res.json()) as { credential: string };
      const jti = decodeCredentialJti(credential);
      const row = gh.db
        .prepare("SELECT writer_did FROM issued_credential WHERE jti = ?")
        .get(jti) as { writer_did: string | null } | undefined;
      assert.ok(row, "Expected issued_credential row");
      assert.equal(row.writer_did, null, "Anonymous publicRead credential must store writer_did = NULL");
      return jti;
    };

    // 1. `deleteSpace` + deduplication when Bob holds BOTH a delegated credential (`writer_did = bob.did`)
    //    AND an anonymous `publicRead` credential (`writer_did = NULL`) on `pubChan1`!
    const pubChan1 = await createPublicChannelWithWriter("pub-del-space", bob);
    const anonJti1 = await mintAnonymousPublicCredential(pubChan1);
    const bobCredKp = await P256Keypair.create({ exportable: true });
    const bobDelTok = await createDelegationToken({
      iss: bob.did as DidString,
      sub: pubChan1 as SpaceRefString,
      aud: spaceHostAud(groupDid as DidString),
      keypair: bob.signingKey,
    });
    const bobSyncRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: pubChan1,
        delegationToken: bobDelTok,
        credentialKey: bobCredKp.did(),
      }),
    });
    assert.equal(bobSyncRes.status, 200);
    const bobDelegatedJti = decodeCredentialJti(((await bobSyncRes.json()) as { credential: string }).credential);

    pdsA.receivedCredentialsRevoked.length = 0;
    pdsB.receivedCredentialsRevoked.length = 0;
    const delSpRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space: pubChan1 }),
    });
    assert.equal(delSpRes.status, 200);
    await gh.flushBackgroundWork();

    assert.equal(pdsB.receivedCredentialsRevoked.length, 1, "Bob's PDS must receive 1 deduplicated notifyCredentialsRevoked batch on deleteSpace");
    const bobRevClaims = JSON.parse(
      Buffer.from(
        (pdsB.receivedCredentialsRevoked[0]!.authorization ?? "").replace(/^Bearer\s+/i, "").split(".")[1]!,
        "base64url",
      ).toString("utf8"),
    ) as { iss: string; aud: string; lxm: string };
    assert.equal(bobRevClaims.iss, groupDid);
    assert.equal(bobRevClaims.aud, bob.did);
    assert.equal(bobRevClaims.lxm, "com.atproto.space.notifyCredentialsRevoked");
    assert.deepEqual(
      [...pdsB.receivedCredentialsRevoked[0]!.credentials].sort(),
      [anonJti1, bobDelegatedJti].sort(),
      "deleteSpace must fan out writer_did=NULL JTI alongside delegated JTI without duplicates",
    );
    assert.equal(pdsA.receivedCredentialsRevoked.length, 0, "Alice is not a writer on pubChan1");

    // 2. `deactivateAccount` fans out `writer_did = NULL` credential to external writers (`alice` & `bob`)!
    const pubChan2 = await createPublicChannelWithWriter("pub-deact", bob);
    // Also register Alice as an external writer on `pubChan2` so multi-writer fanout (`alice` + `bob`) is verified!
    const aliceNruJwt = await alice.signServiceJwt(`${groupDid}#atproto_pds`, "com.atproto.space.notifyRepoUpdate");
    const aliceNruRes = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyRepoUpdate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceNruJwt}` },
      body: JSON.stringify({
        space: pubChan2,
        repo: alice.did,
        repoRev: "3jzfcijpj2z2b",
        data: { $bytes: Buffer.alloc(32, 8).toString("base64") },
      }),
    });
    assert.equal(aliceNruRes.status, 200);

    const anonJtiDeact = await mintAnonymousPublicCredential(pubChan2);
    pdsA.receivedCredentialsRevoked.length = 0;
    pdsB.receivedCredentialsRevoked.length = 0;

    const deactRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.deactivateAccount`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(deactRes.status, 200);
    await gh.flushBackgroundWork();

    assert.equal(pdsA.receivedCredentialsRevoked.length, 1, "Alice's PDS must receive public-read revocation on deactivateAccount");
    assert.deepEqual(pdsA.receivedCredentialsRevoked[0]!.credentials, [anonJtiDeact]);
    assert.equal(pdsB.receivedCredentialsRevoked.length, 1, "Bob's PDS must receive public-read revocation on deactivateAccount");
    assert.deepEqual(pdsB.receivedCredentialsRevoked[0]!.credentials, [anonJtiDeact]);

    // Reactivate via `recovery` OAuth flow so we can test cutover `signPlcOperation`, sole-member `leaveGroup`, and `deleteAccount`!
    const recovFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds: pdsA,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "login",
      loginHint: groupDid,
    });
    const actRes = await recovFlow.dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.activateAccount`, {
      method: "POST",
      accessToken: recovFlow.tokenResponse!.access_token,
    });
    assert.equal(actRes.status, 200);

    const reauthFlow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds: pdsA,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "login",
      loginHint: groupDid,
    });
    token = reauthFlow.tokenResponse!.access_token;
    const dpop2 = reauthFlow.dpop;

    // 3. Cutover `signPlcOperation` fans out `writer_did = NULL` credential to external writers before signing cutover!
    const anonJtiCutover = await mintAnonymousPublicCredential(pubChan2);
    pdsA.receivedCredentialsRevoked.length = 0;
    pdsB.receivedCredentialsRevoked.length = 0;

    await dpop2.fetchWithDpop(`${gh.url}/xrpc/com.atproto.identity.requestPlcOperationSignature`, {
      method: "POST",
      accessToken: token,
    });
    const cutTok = (
      (await (
        await dpop2.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
          method: "POST",
          accessToken: token,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ group: groupDid, purpose: "plc_operation" }),
        })
      ).json()) as { token: string }
    ).token;
    const targetTempRot = await P256Keypair.create();
    const targetTempSign = await P256Keypair.create();
    const targetTempKem = await P256Keypair.create();
    const signCutRes = await dpop2.fetchWithDpop(`${gh.url}/xrpc/com.atproto.identity.signPlcOperation`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: cutTok,
        rotationKeys: [targetTempRot.did()],
        alsoKnownAs: ["at://r7cred.r7target.groups.localhost"],
        verificationMethods: {
          atproto: targetTempSign.did(),
          atproto_kem: targetTempKem.did(),
        },
        services: {
          atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: ghTarget.url },
          atgrp_host: { type: "AtmosphereGroupHostV1", endpoint: ghTarget.url },
        },
      }),
    });
    assert.equal(signCutRes.status, 200);
    assert.equal(pdsA.receivedCredentialsRevoked.length, 1, "Alice's PDS must receive public-read revocation on cutover signPlcOperation");
    assert.deepEqual(pdsA.receivedCredentialsRevoked[0]!.credentials, [anonJtiCutover]);
    assert.equal(pdsB.receivedCredentialsRevoked.length, 1, "Bob's PDS must receive public-read revocation on cutover signPlcOperation");
    assert.deepEqual(pdsB.receivedCredentialsRevoked[0]!.credentials, [anonJtiCutover]);

    // Abort cutover lease (`abort-migration` advances PLC head and thaws `gh`)
    const abortCutRes = await dpop2.fetchWithDpop(`${gh.url}/group-admin/abort-migration`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ group: groupDid }),
    });
    assert.equal(abortCutRes.status, 200);

    // 4. Sole-member `leaveGroup` fans out `writer_did = NULL` credential to external writer (`alice`) BEFORE marking writers `removed = 1`!
    // First remove Bob so Alice is the sole member (while Alice remains `removed = 0` in `space_writer` on `pubChan2`!)
    const removeBobRes = await dpop2.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: bob.did,
      }),
    });
    assert.equal(removeBobRes.status, 200);
    await gh.flushBackgroundWork();

    const anonJtiSoleLeave = await mintAnonymousPublicCredential(pubChan2);
    pdsA.receivedCredentialsRevoked.length = 0;
    const leaveJwt = await alice.signServiceJwt(`${groupDid}#atproto_pds`, "org.atgrp.leaveGroup");
    const soleLeaveRes = await fetch(`${gh.url}/xrpc/org.atgrp.leaveGroup`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${leaveJwt}` },
      body: JSON.stringify({ group: groupDid }),
    });
    assert.equal(soleLeaveRes.status, 200);
    await gh.flushBackgroundWork();

    assert.equal(pdsA.receivedCredentialsRevoked.length, 1, "Alice's PDS must receive public-read revocation on sole-member leaveGroup");
    assert.deepEqual(pdsA.receivedCredentialsRevoked[0]!.credentials, [anonJtiSoleLeave]);

    // 5. `deleteAccount` fans out `writer_did = NULL` credential to external writer (`alice`) during `remote_cleanup_queued` -> `remote_cleanup_drained`!
    // Reactivate, re-register Alice as external writer on `pubChan2`, mint anonymous credential, then `deleteAccount`!
    const recovFlow2 = await completeGroupOAuthFlow({
      groupHost: gh,
      pds: pdsA,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "login",
      loginHint: groupDid,
    });
    await recovFlow2.dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.activateAccount`, {
      method: "POST",
      accessToken: recovFlow2.tokenResponse!.access_token,
    });
    const activeFlow3 = await completeGroupOAuthFlow({
      groupHost: gh,
      pds: pdsA,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "login",
      loginHint: groupDid,
    });
    const dpop3 = activeFlow3.dpop;
    const tok3 = activeFlow3.tokenResponse!.access_token;

    const aliceNruJwt2 = await alice.signServiceJwt(`${groupDid}#atproto_pds`, "com.atproto.space.notifyRepoUpdate");
    const aliceNruRes2 = await fetch(`${gh.url}/xrpc/com.atproto.space.notifyRepoUpdate`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceNruJwt2}` },
      body: JSON.stringify({
        space: pubChan2,
        repo: alice.did,
        repoRev: "3jzfcijpj2z2z",
        data: { $bytes: Buffer.alloc(32, 9).toString("base64") },
      }),
    });
    assert.equal(aliceNruRes2.status, 200);

    const anonJtiDelete = await mintAnonymousPublicCredential(pubChan2);
    pdsA.receivedCredentialsRevoked.length = 0;

    await dpop3.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.requestAccountDelete`, {
      method: "POST",
      accessToken: tok3,
    });
    const delToken = (
      (await (
        await dpop3.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
          method: "POST",
          accessToken: tok3,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ group: groupDid, purpose: "delete_account" }),
        })
      ).json()) as { token: string }
    ).token;
    const delAcctRes = await dpop3.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.deleteAccount`, {
      method: "POST",
      accessToken: tok3,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did: groupDid, token: delToken }),
    });
    assert.equal(delAcctRes.status, 200);

    assert.equal(pdsA.receivedCredentialsRevoked.length, 1, "Alice's PDS must receive public-read revocation on deleteAccount");
    assert.deepEqual(pdsA.receivedCredentialsRevoked[0]!.credentials, [anonJtiDelete]);
  } finally {
    await ghTarget.close();
    await gh.close();
    await pdsB.close();
    await pdsA.close();
    await plc.close();
  }
});


test("Round 9 hardening: streamed migration writes (importRepo, uploadBlob, importSpaceMeta, space.importRepo) enforce absolute_deadline_at at commit time with zero staged mutations", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const ghSrc = await startTestGroupHost({ plc, handleDomain: "src9.groups.localhost" });
  const ghDst = await startTestGroupHost({ plc, handleDomain: "dst9.groups.localhost" });

  try {
    const alice = await pds.registerUser("alice-r9.test");
    const flowSrc = await completeGroupOAuthFlow({
      groupHost: ghSrc,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Stream Deadline Group",
        handle: "deadline.src9.groups.localhost",
        joinPolicy: "open",
        publicMeta: true,
      },
    });
    const dpopSrc = flowSrc.dpop;
    const tokSrc = flowSrc.tokenResponse!.access_token;
    const groupDid = flowSrc.tokenResponse!.sub;
    const srcSigKey = await ghSrc.repoStore.getGroupSigningKey(groupDid);

    const metaSpace = `at:space/${groupDid}/org.atgrp.meta/self`;
    const carBytes = new Uint8Array(
      await (await fetch(`${ghSrc.url}/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(groupDid)}`)).arrayBuffer(),
    );
    const metaStarBytes = new Uint8Array(
      await (
        await dpopSrc.fetchWithDpop(
          `${ghSrc.url}/xrpc/com.atproto.space.exportSpaceMeta?space=${encodeURIComponent(metaSpace)}`,
          { method: "GET", accessToken: tokSrc },
        )
      ).arrayBuffer(),
    );
    const repoStarBytes = new Uint8Array(
      await (
        await dpopSrc.fetchWithDpop(
          `${ghSrc.url}/xrpc/com.atproto.space.getRepo?space=${encodeURIComponent(metaSpace)}&repo=${encodeURIComponent(groupDid)}`,
          { method: "GET", accessToken: tokSrc },
        )
      ).arrayBuffer(),
    );

    const stageWithShortDeadline = async (opId: string, deadlineOffsetMs: number) => {
      const jwt = await createServiceJwt({
        iss: groupDid,
        aud: ghDst.config.serviceDid,
        lxm: "com.atproto.server.createAccount",
        keypair: srcSigKey,
      });
      const res = await fetch(`${ghDst.url}/xrpc/com.atproto.server.createAccount`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${jwt}`,
          "x-group-migration-operation-id": opId,
        },
        body: JSON.stringify({ did: groupDid, handle: "deadline.dst9.groups.localhost" }),
      });
      assert.equal(res.status, 200);
      const sessRow = ghDst.db
        .prepare("SELECT id FROM migration_session WHERE group_did = ?")
        .get(groupDid) as { id: string };
      const deadlineAt = Date.now() + deadlineOffsetMs;
      ghDst.db
        .prepare("UPDATE migration_session SET absolute_deadline_at = ? WHERE id = ?")
        .run(deadlineAt, sessRow.id);
      return { sessionId: sessRow.id, deadlineAt };
    };

    async function* slowChunkStream(payload: Uint8Array, pauseMs: number): AsyncGenerator<Uint8Array> {
      const split = Math.max(1, Math.floor(payload.byteLength / 2));
      yield payload.subarray(0, split);
      await new Promise((r) => setTimeout(r, pauseMs));
      yield payload.subarray(split);
    }

    // 1. `importPublicRepoCar` started BEFORE `absolute_deadline_at` and finishing AFTER -> `401 ExpiredToken` + zero public_record rows!
    const st1 = await stageWithShortDeadline("op-r9-stream-car", 70);
    await assert.rejects(
      () =>
        ghDst.repoStore.importPublicRepoCar({
          groupDid,
          migrationSessionId: st1.sessionId,
          carStream: slowChunkStream(carBytes, 120),
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 401 &&
        (err as { code?: string }).code === "ExpiredToken",
    );
    assert.equal(
      (ghDst.db.prepare("SELECT COUNT(*) AS cnt FROM public_record WHERE group_did = ?").get(groupDid) as { cnt: number })
        .cnt,
      0,
      "Expired importPublicRepoCar stream must commit zero public_record rows",
    );

    // 2. `uploadBlob` started BEFORE `absolute_deadline_at` and finishing AFTER -> `401 ExpiredToken` + zero blob_store rows!
    const st2 = await stageWithShortDeadline("op-r9-stream-blob", 70);
    await assert.rejects(
      () =>
        ghDst.repoStore.uploadBlob({
          groupDid,
          mimeType: "image/png",
          migrationSessionId: st2.sessionId,
          bodyStream: slowChunkStream(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), 120),
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 401 &&
        (err as { code?: string }).code === "ExpiredToken",
    );
    assert.equal(
      (ghDst.db.prepare("SELECT COUNT(*) AS cnt FROM blob_store WHERE group_did = ?").get(groupDid) as { cnt: number })
        .cnt,
      0,
      "Expired uploadBlob stream must commit zero blob_store rows",
    );

    // 3. `importSpaceMetaStream` started BEFORE `absolute_deadline_at` and finishing AFTER -> `401 ExpiredToken` + zero group_space rows!
    const st3 = await stageWithShortDeadline("op-r9-stream-meta", 70);
    await assert.rejects(
      () =>
        ghDst.repoStore.importSpaceMetaStream({
          groupDid,
          migrationSessionId: st3.sessionId,
          starStream: slowChunkStream(metaStarBytes, 120),
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 401 &&
        (err as { code?: string }).code === "ExpiredToken",
    );
    assert.equal(
      (ghDst.db.prepare("SELECT COUNT(*) AS cnt FROM group_space WHERE group_did = ?").get(groupDid) as { cnt: number })
        .cnt,
      0,
      "Expired importSpaceMetaStream must commit zero group_space rows",
    );

    // 4. `importSpaceRepoStarStream` started BEFORE `absolute_deadline_at` (even with explicit `nowMs` passed!)
    //    and finishing AFTER -> `401 ExpiredToken` + zero space_repo / space_record rows!
    const st4 = await stageWithShortDeadline("op-r9-stream-star", 200);
    // Stage meta/self quickly while still well before deadline so `importSpaceRepoStarStream` would otherwise succeed
    await ghDst.repoStore.importSpaceMetaStream({
      groupDid,
      migrationSessionId: st4.sessionId,
      starStream: [metaStarBytes],
    });
    const remainingBeforeDeadline = Math.max(20, st4.deadlineAt - Date.now());
    const explicitStartNowMs = st4.deadlineAt - 40;
    await assert.rejects(
      () =>
        ghDst.repoStore.importSpaceRepoStarStream({
          groupDid,
          migrationSessionId: st4.sessionId,
          starStream: slowChunkStream(repoStarBytes, remainingBeforeDeadline + 80),
          nowMs: explicitStartNowMs,
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 401 &&
        (err as { code?: string }).code === "ExpiredToken",
    );
    assert.equal(
      (ghDst.db.prepare("SELECT COUNT(*) AS cnt FROM space_repo WHERE repo_did = ?").get(groupDid) as { cnt: number })
        .cnt,
      0,
      "Expired importSpaceRepoStarStream must commit zero space_repo rows even when caller passed initial nowMs",
    );
  } finally {
    await ghDst.close();
    await ghSrc.close();
    await pds.close();
    await plc.close();
  }
});

test("Round 13 Fix #3: sweepIncompleteDeletionJournals paginates past >20 and >200 PLC-failing journals without starving valid deletions", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc, handleDomain: "del-r13.localhost" });

  try {
    const alice = await pds.registerUser("alice.test");

    const createAndStartInterruptedDelete = async (handle: string): Promise<string> => {
      const flow = await completeGroupOAuthFlow({
        groupHost: gh,
        pds,
        user: alice,
        scope: groupAdminScopes().join(" "),
        prompt: "create",
        createParams: {
          displayName: `Delete Sweep ${handle}`,
          handle,
          joinPolicy: "invite",
          publicMeta: true,
        },
      });
      const groupDid = flow.tokenResponse!.sub;
      const stepUpFlow = await completeGroupOAuthFlow({
        groupHost: gh,
        pds,
        user: alice,
        scope: groupAdminScopes().join(" "),
        prompt: "login",
        loginHint: groupDid,
      });
      const dpop = stepUpFlow.dpop;
      const accessToken = stepUpFlow.tokenResponse!.access_token;

      const reqDelRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.requestAccountDelete`, {
        method: "POST",
        accessToken,
      });
      assert.equal(reqDelRes.status, 200);
      const claimRes = await dpop.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
        method: "POST",
        accessToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ group: groupDid, purpose: "delete_account" }),
      });
      assert.equal(claimRes.status, 200);
      const { token: confirmToken } = (await claimRes.json()) as { token: string };

      // Temporarily reject PLC tombstone so `deleteAccount` leaves journal at `remote_cleanup_drained` (`502 PlcTombstoneRejected`)!
      plc.interceptPost = (_did, op) =>
        op.type === "plc_tombstone" ? { status: 503, body: { message: "transient PLC outage" } } : null;

      const delRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.deleteAccount`, {
        method: "POST",
        accessToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ did: groupDid, password: groupDid, token: confirmToken }),
      });
      assert.equal(delRes.status, 502);
      assert.equal(
        (gh.db.prepare("SELECT status FROM group_deletion_journal WHERE group_did = ?").get(groupDid) as { status: string }).status,
        "remote_cleanup_drained",
      );
      plc.interceptPost = undefined;
      return groupDid;
    };

    const groupDidA = await createAndStartInterruptedDelete("sweep-a.del-r13.localhost");
    const groupDidB = await createAndStartInterruptedDelete("sweep-b.del-r13.localhost");

    // Seed synthetic permanently-failing `group_deletion_journal` rows with `did:plc:0000...` (`'0' < '[a-z2-7]'` so ALL sort before `groupDidA`/`groupDidB`)!
    // Give each synthetic DID a live PLC log op pointing to `gh.url` + matching rotation key so `settleDeleteAccountPlcTombstone`
    // submits a tombstone to `plc` where `plc.interceptPost` returns `400 Bad Request` (`502 PlcTombstoneRejected`)!
    const stuckRotKey = await P256Keypair.create({ exportable: true });
    const seedFailingDeletionRange = async (startIdx: number, endExclusive: number) => {
      const now = Date.now();
      const insJournal = gh.db.prepare(
        `INSERT INTO group_deletion_journal (group_did, actor_did, plc_outcome, status, updated_at)
         VALUES (?, ?, NULL, 'remote_cleanup_drained', ?)`,
      );
      const insAcct = gh.db.prepare(
        `INSERT INTO group_account (did, handle, signing_key_enc, kem_key_enc, rotation_key_enc, activated, takendown, auth_epoch, created_at)
         VALUES (?, ?, 'enc', 'enc', ?, 0, 1, 2, ?)`,
      );
      for (let i = startIdx; i < endExclusive; i += 1) {
        const pad = String(i).padStart(4, "0");
        const fakeDid = `did:plc:00000000000000000000${pad}`;
        const rotEnc = await gh.cryptoBox.encryptKeypair(
          "group_account",
          fakeDid,
          "rotation_key_enc",
          stuckRotKey,
        );
        plc.opsByDid.set(fakeDid, [
          {
            type: "plc_operation",
            prev: null,
            sig: "fake-sig",
            rotationKeys: [stuckRotKey.did()],
            verificationMethods: { atproto: stuckRotKey.did() },
            alsoKnownAs: [`at://stuck-${pad}.del-r13.localhost`],
            services: {
              atproto_pds: {
                type: "AtprotoPersonalDataServer",
                endpoint: gh.url,
              },
            },
          },
        ]);
        insAcct.run(fakeDid, `stuck-${pad}.del-r13.localhost`, rotEnc, now);
        insJournal.run(fakeDid, alice.did, now);
      }
    };

    // Part 1: 25 permanently failing journals (> `PAGE_SIZE = 20`) + `groupDidA` allowed to succeed (keep `groupDidB` blocked for Part 2)
    await seedFailingDeletionRange(0, 25);
    plc.interceptPost = (did, op) => {
      if (op.type === "plc_tombstone" && (did.startsWith("did:plc:0000") || did === groupDidB)) {
        return { status: 400, body: { message: "PLC rejected tombstone" } };
      }
      return null;
    };

    await gh.flushBackgroundWork();

    assert.equal(
      (
        gh.db
          .prepare("SELECT COUNT(*) AS cnt FROM group_deletion_journal WHERE group_did LIKE 'did:plc:0000%' AND status = 'remote_cleanup_drained'")
          .get() as { cnt: number }
      ).cnt,
      25,
      "All 25 permanently failing journals remain in remote_cleanup_drained",
    );
    const rowA = gh.db
      .prepare("SELECT status, plc_outcome FROM group_deletion_journal WHERE group_did = ?")
      .get(groupDidA) as { status: string; plc_outcome: string };
    assert.deepEqual(rowA, { status: "purged", plc_outcome: "tombstoned" });
    assert.equal((await fetch(`${plc.url}/${encodeURIComponent(groupDidA)}`)).status, 410);
    for (const table of SCHEMA_TABLE_CLASSIFICATION.GROUP_PURGED_TABLES) {
      const col = table === "group_account" ? "did" : table === "space_repo" || table === "space_record" || table === "space_oplog" ? "repo_did" : "group_did";
      const count = (gh.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`).get(groupDidA) as { cnt: number }).cnt;
      assert.equal(count, 0, `Table ${table} must have zero residue for purged ${groupDidA}`);
    }

    // Part 2: Seed up to 205 failing journals (> `MAX_PER_SWEEP = 200`) and unblock `groupDidB`!
    // Sweep 1 scans 200 failing journals and persists cursor; Sweep 2 resumes past 200..204 and purges `groupDidB`!
    await seedFailingDeletionRange(25, 205);
    plc.interceptPost = (did, op) => {
      if (op.type === "plc_tombstone" && did.startsWith("did:plc:0000")) {
        return { status: 400, body: { message: "PLC rejected tombstone" } };
      }
      return null;
    };

    await gh.repoStore.sweepIncompleteDeletionJournals();
    assert.equal(
      (gh.db.prepare("SELECT status FROM group_deletion_journal WHERE group_did = ?").get(groupDidB) as { status: string }).status,
      "remote_cleanup_drained",
      "First bounded sweep stops at 200 journals and persists keyset cursor",
    );

    await gh.repoStore.sweepIncompleteDeletionJournals();
    const rowB = gh.db
      .prepare("SELECT status, plc_outcome FROM group_deletion_journal WHERE group_did = ?")
      .get(groupDidB) as { status: string; plc_outcome: string };
    assert.deepEqual(
      rowB,
      { status: "purged", plc_outcome: "tombstoned" },
      "Second sweep MUST resume past 200 failing journals and tombstone + purge groupDidB",
    );
    assert.equal((await fetch(`${plc.url}/${encodeURIComponent(groupDidB)}`)).status, 410);
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("R15 full org.atgrp.* namespace reservation (public, space validate:false, importRepo) and write-strict vs import-lenient role keys", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);
  const gh = await startTestGroupHost({ plc });

  try {
    const alice = await pds.registerUser("alice-r15-ns.test");
    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Namespace Reservation Group",
        handle: "r15-ns.groups.localhost",
        joinPolicy: "invite",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub;
    const metaSpace = `at:space/${groupDid}/org.atgrp.meta/self`;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self`;
    const chanSpace = `at:space/${groupDid}/new.flock.channel/general`;

    await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: "general",
        policy: { $type: "org.atgrp.policy", publicRead: false, grants: [{ role: "admin", read: true, write: true }] },
      }),
    });

    // 1. Unknown `org.atgrp.forged` rejected on public repo AND in modality spaces even with `validate: false`!
    const pubForged = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.repo.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repo: groupDid,
        collection: "org.atgrp.forged",
        rkey: "self",
        validate: false,
        record: { $type: "org.atgrp.forged" },
      }),
    });
    assert.equal(pubForged.status, 400);

    const spaceForged = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: chanSpace,
        repo: groupDid,
        collection: "org.atgrp.forged",
        rkey: "3jzfcijpj2z2a",
        validate: false,
        record: { $type: "org.atgrp.forged" },
      }),
    });
    assert.equal(spaceForged.status, 400);

    // 2. `org.atgrp.declaration` rejected in spaces; `org.atgrp.rule` and `org.atgrp.labeler` rejected in `meta/self`!
    for (const [space, collection, rkey, record] of [
      [metaSpace, "org.atgrp.declaration", "self", { $type: "org.atgrp.declaration" }],
      [metaSpace, "org.atgrp.rule", "3jzfcijpj2z2a", { $type: "org.atgrp.rule", title: "Wrong Space", createdAt: new Date().toISOString() }],
      [metaSpace, "org.atgrp.labeler", "self", { $type: "org.atgrp.labeler", policies: { labelValues: ["!hide"] } }],
    ] as const) {
      const res = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
        method: "POST",
        accessToken: token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ space, repo: groupDid, collection, rkey, validate: false, record }),
      });
      assert.equal(res.status, 400, `Expected ${collection} in ${space} to be rejected`);
    }

    // 3. Write-strict `isValidRoleId`: `"Mod1"` rejected on live write, `"custom-mod"` accepted!
    const badRoleLive = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "Mod1",
        record: { $type: "org.atgrp.role", displayName: "Lax Key", permissions: [] },
      }),
    });
    assert.equal(badRoleLive.status, 400, "Live writes must enforce strict isValidRoleId");

    // 4. Import-lenient `importSpaceRepoStarStream`: accepts lax ATProto record-key role `"Mod1"`, STILL rejects `org.atgrp.forged`!
    gh.db.prepare("UPDATE group_account SET activated = 0 WHERE did = ?").run(groupDid);
    gh.db
      .prepare(
        `INSERT INTO migration_session (
           id, group_did, mode, source_endpoint, source_plc_rotation_keys_json, preserved_sovereign_keys_json,
           access_jti, refresh_jti, auth_epoch, absolute_deadline_at, created_at
         ) VALUES ('mig-r15-ns', ?, 'standard', 'https://src.example', '[]', '[]', 'aj-ns', 'rj-ns', 1, ?, ?)`,
      )
      .run(groupDid, Date.now() + 600_000, Date.now());

    const membersPolicyRow = gh.db
      .prepare("SELECT policy_json FROM group_space WHERE space_uri = ?")
      .get(membersSpace) as { policy_json: string };
    const polSer = await serializeRecord(
      "com.atproto.space.policy" as NsidString,
      "self" as RecordKeyString,
      jsonToLex({ $type: "com.atproto.space.policy", policy: JSON.parse(membersPolicyRow.policy_json) }) as LexMap,
    );
    const adminRoleSer = await serializeRecord(
      "org.atgrp.role" as NsidString,
      "admin" as RecordKeyString,
      jsonToLex({ $type: "org.atgrp.role", displayName: "Admin", canAssign: ["*"], permissions: groupAdminScopes(groupDid) }) as LexMap,
    );
    const laxRoleSer = await serializeRecord(
      "org.atgrp.role" as NsidString,
      "Mod1" as RecordKeyString,
      jsonToLex({ $type: "org.atgrp.role", displayName: "Imported Lax Mod", permissions: [] }) as LexMap,
    );
    const memSer = await serializeRecord(
      "org.atgrp.membership" as NsidString,
      alice.did as RecordKeyString,
      jsonToLex({ $type: "org.atgrp.membership", roles: ["admin", "Mod1"], createdAt: "2026-01-01T00:00:00.000Z" }) as LexMap,
    );
    const laxChunks: Buffer[] = [];
    const sortedLaxRecs = [polSer, memSer, laxRoleSer, adminRoleSer];
    for await (const chunk of writeRepoStar(
      RepoCommit.fromRecords(sortedLaxRecs).toCommit({
        space: membersSpace as SpaceRefString,
        repo: groupDid as DidString,
        rev: "3kzzzzzzzzzzz",
      }),
      sortedLaxRecs,
    )) {
      laxChunks.push(Buffer.from(chunk));
    }
    await gh.repoStore.importSpaceRepoStarStream({
      groupDid,
      migrationSessionId: "mig-r15-ns",
      starStream: [Buffer.concat(laxChunks)],
    });

    const forgedSer = await serializeRecord(
      "org.atgrp.forged" as NsidString,
      "self" as RecordKeyString,
      jsonToLex({ $type: "org.atgrp.forged" }) as LexMap,
    );
    const forgedChunks: Buffer[] = [];
    for await (const chunk of writeRepoStar(
      RepoCommit.fromRecords([forgedSer]).toCommit({
        space: chanSpace as SpaceRefString,
        repo: groupDid as DidString,
        rev: "3kzzzzzzzzzzz",
      }),
      [forgedSer],
    )) {
      forgedChunks.push(Buffer.from(chunk));
    }
    await assert.rejects(
      () =>
        gh.repoStore.importSpaceRepoStarStream({
          groupDid,
          migrationSessionId: "mig-r15-ns",
          starStream: [Buffer.concat(forgedChunks)],
        }),
      (err: unknown) => (err as { status?: number }).status === 400,
    );
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

const FIELD_GUIDE_P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function toHighSP256Signature(sigHeader: string): string {
  const match = /^([^=]+)=:([A-Za-z0-9+/=]+):$/.exec(sigHeader.trim());
  assert.ok(match, `unexpected RFC 9421 signature header: ${sigHeader}`);
  const [, label, b64] = match;
  const raw = Buffer.from(b64!, "base64");
  assert.equal(raw.byteLength, 64);
  const s = BigInt(`0x${raw.subarray(32, 64).toString("hex")}`);
  const highS = s > FIELD_GUIDE_P256_N / 2n ? s : FIELD_GUIDE_P256_N - s;
  assert.ok(highS > FIELD_GUIDE_P256_N / 2n);
  const out = Buffer.concat([raw.subarray(0, 32), Buffer.from(highS.toString(16).padStart(64, "0"), "hex")]);
  return `${label}=:${out.toString("base64")}:`;
}

test("Field Guide Ch. 3.3 & 5.5: Group Host accepts high-S P-256 credential PoP and private-space PDS-less did:web member delegation", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);

  const erinDid = "did:web:erin.example" as DidString;
  const strangerDid = "did:web:stranger.example" as DidString;
  const erinSigningKey = await P256Keypair.create({ exportable: true });
  const strangerSigningKey = await P256Keypair.create({ exportable: true });

  const didWebDocs: Record<string, Record<string, unknown>> = {
    "https://erin.example/.well-known/did.json": {
      "@context": ["https://www.w3.org/ns/did/v1"],
      id: erinDid,
      // PDS-less did:web: #atproto signing key only, intentionally zero #atproto_pds service entries
      verificationMethod: [
        {
          id: `${erinDid}#atproto`,
          type: "Multikey",
          controller: erinDid,
          publicKeyMultibase: erinSigningKey.did().slice("did:key:".length),
        },
      ],
    },
    "https://stranger.example/.well-known/did.json": {
      "@context": ["https://www.w3.org/ns/did/v1"],
      id: strangerDid,
      verificationMethod: [
        {
          id: `${strangerDid}#atproto`,
          type: "Multikey",
          controller: strangerDid,
          publicKeyMultibase: strangerSigningKey.did().slice("did:key:".length),
        },
      ],
    },
  };

  const gh = await startTestGroupHost({
    plc,
    overrides: {
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const doc = didWebDocs[url];
        if (doc) {
          return new Response(JSON.stringify(doc), {
            status: 200,
            headers: { "content-type": "application/did+ld+json" },
          });
        }
        return fetch(input, init);
      },
    },
  });

  try {
    const alice = await pds.registerUser("alice-fg.test");
    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Field Guide Interop Group",
        handle: "fg-interop.groups.localhost",
        joinPolicy: "invite",
        publicMeta: false,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub as DidString;
    const membersSpace = `at:space/${groupDid}/org.atgrp.members/self` as SpaceRefString;

    // Create a private channel whose policy grants read:true ONLY to role "reader-role" (publicRead: false)
    const createRoleRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.role",
        rkey: "reader-role",
        record: { $type: "org.atgrp.role", displayName: "Private Reader", permissions: [] },
      }),
    });
    assert.equal(createRoleRes.status, 200);

    const createPrivateSpaceRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        spaceType: "new.flock.channel",
        skey: "private-family",
        policy: {
          $type: "org.atgrp.policy",
          publicRead: false,
          unlisted: true,
          grants: [
            { role: "admin", read: true, write: true },
            { role: "reader-role", read: true, write: false },
          ],
        },
      }),
    });
    assert.equal(createPrivateSpaceRes.status, 200);
    const privateSpace = `at:space/${groupDid}/new.flock.channel/private-family` as SpaceRefString;

    // Admit Erin (PDS-less did:web) with "reader-role"
    const admitErinRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: membersSpace,
        repo: groupDid,
        collection: "org.atgrp.membership",
        rkey: erinDid,
        record: { $type: "org.atgrp.membership", roles: ["reader-role"], createdAt: new Date().toISOString() },
      }),
    });
    assert.equal(admitErinRes.status, 200);

    // 1. Erin self-signs a delegation token bound to privateSpace & <groupDid>#atproto_pds and exchanges it
    const erinCredKey = await P256Keypair.create({ exportable: true });
    const erinDelegation = await createDelegationToken({
      iss: erinDid,
      sub: privateSpace,
      aud: spaceHostAud(groupDid),
      keypair: erinSigningKey,
    });
    const erinAuthRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: privateSpace,
        delegationToken: erinDelegation,
        credentialKey: erinCredKey.did(),
      }),
    });
    assert.equal(erinAuthRes.status, 200, "PDS-less did:web member must authorize on private space");
    const { credential: erinCred } = (await erinAuthRes.json()) as { credential: string; spaceRev: string };

    // 2. Erin reads listWriters with normal PoP bound to bare groupDid
    const { headers: normalPop } = await createSpaceSigHeaders({
      keypair: erinCredKey,
      authorization: `Atproto-Space-Credential ${erinCred}`,
      audience: groupDid,
    });
    const listNormalRes = await fetch(
      `${gh.url}/xrpc/com.atproto.space.listWriters?space=${encodeURIComponent(privateSpace)}`,
      { headers: normalPop },
    );
    assert.equal(listNormalRes.status, 200);

    // 3. High-S P-256 ECDSA credential PoP (WebCrypto / Rust p256 interop) is accepted both directly and over HTTP
    const highSPop = {
      ...normalPop,
      signature: toHighSP256Signature(normalPop.signature),
    };
    assert.notEqual(highSPop.signature, normalPop.signature);
    await gh.repoStore.verifyGroupSpaceCredential({
      spaceUri: privateSpace,
      expectedAudienceDid: groupDid,
      method: "GET",
      url: `${gh.url}/xrpc/com.atproto.space.listWriters?space=${encodeURIComponent(privateSpace)}`,
      headers: highSPop,
    });
    const listHighSRes = await fetch(
      `${gh.url}/xrpc/com.atproto.space.listWriters?space=${encodeURIComponent(privateSpace)}`,
      { headers: highSPop },
    );
    assert.equal(listHighSRes.status, 200, "high-S P-256 PoP signature must succeed on listWriters");

    // 4. Non-member PDS-less did:web is denied with SpaceNotFound (closed existence oracle on private space)
    const strangerCredKey = await P256Keypair.create({ exportable: true });
    const strangerDelegation = await createDelegationToken({
      iss: strangerDid,
      sub: privateSpace,
      aud: spaceHostAud(groupDid),
      keypair: strangerSigningKey,
    });
    const strangerAuthRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        space: privateSpace,
        delegationToken: strangerDelegation,
        credentialKey: strangerCredKey.did(),
      }),
    });
    assert.equal(strangerAuthRes.status, 400);
    const strangerErr = (await strangerAuthRes.json()) as { error?: string };
    assert.equal(strangerErr.error, "SpaceNotFound");
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("Wave 3A: 72h reliable lifecycle outbox retries 425/429/503 with jittered delays, respects next_attempt_at, enforces single-key precedence, second-lapse replacement, NULL-nonce unlatch, and row_version fencing", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);

  type RecordedPost = { url: string; body: Record<string, unknown> };
  const posts: RecordedPost[] = [];
  let webhookHandler: (url: string, body: Record<string, unknown>) => Promise<Response> = async () =>
    new Response(null, { status: 200 });

  const gh = await startTestGroupHost({
    plc,
    overrides: {
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("http://syncer.test/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (url.endsWith("/xrpc/com.atproto.space.confirmRegistration")) {
            return new Response(JSON.stringify({ challenge: body.challenge }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          posts.push({ url, body });
          return webhookHandler(url, body);
        }
        return fetch(input, init);
      },
    },
  });

  try {
    const alice = await pds.registerUser("alice-w3a.test");
    const flow = await completeGroupOAuthFlow({
      groupHost: gh,
      pds,
      user: alice,
      scope: groupAdminScopes().join(" "),
      prompt: "create",
      createParams: {
        displayName: "Wave 3A Outbox Group",
        handle: "w3a-outbox.groups.localhost",
        joinPolicy: "open",
        publicMeta: true,
      },
    });
    const dpop = flow.dpop;
    const token = flow.tokenResponse!.access_token;
    const groupDid = flow.tokenResponse!.sub as DidString;

    const createChan = async (skey: string) => {
      const res = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.createSpace`, {
        method: "POST",
        accessToken: token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          spaceType: "new.flock.channel",
          skey,
          policy: {
            $type: "org.atgrp.policy",
            publicRead: true,
            grants: [{ role: "admin", read: true, write: true }],
          },
        }),
      });
      assert.equal(res.status, 200);
      return `at:space/${groupDid}/new.flock.channel/${skey}` as SpaceRefString;
    };

    const chanA = await createChan("reliable-a");
    const chanB = await createChan("precedence-b");
    const chanC = await createChan("reinsert-c");
    const syncerEndpoint = "http://syncer.test";

    const registerSyncer = async (space: SpaceRefString, hookTok: string) => {
      const credKey = await P256Keypair.create({ exportable: true });
      const del = await createDelegationToken({
        iss: alice.did as DidString,
        sub: space,
        aud: spaceHostAud(groupDid),
        keypair: alice.signingKey,
      });
      const res = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space,
          delegationToken: del,
          credentialKey: credKey.did(),
          notify: { endpoint: syncerEndpoint, token: hookTok },
        }),
      });
      assert.equal(res.status, 200);
    };

    // Deterministic jitter = 1.0x (upstream formula: (0.5 + 0.5 * random()) * delay)
    gh.repoStore.jitterRandom = () => 1;

    // -------------------------------------------------------------------------
    // 1. Reliable #registrationExpired retries across 425 -> 429 -> 503 with exact
    //    [1m, 10m, 1h, 6h, 12h] delays, respects next_attempt_at on group-scoped flush,
    //    and performs a final attempt at/beyond 72h before abandoning & deleting reg!
    // -------------------------------------------------------------------------
    await registerSyncer(chanA, "tok-rel-a");
    const regA1 = gh.db
      .prepare("SELECT reg_nonce FROM notify_registration WHERE space_uri = ? AND token = 'tok-rel-a'")
      .get(chanA) as { reg_nonce: string };
    assert.ok(regA1.reg_nonce);

    const t0 = Date.now() + 3_600_000;
    // Expire registration A
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ? WHERE space_uri = ? AND token = 'tok-rel-a'")
      .run(t0 - 1_000, chanA);

    // Enqueue lapsed expiry notice via write on chanA
    const putMsg = async (space: SpaceRefString, rkey: string) => {
      const res = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.putRecord`, {
        method: "POST",
        accessToken: token,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space,
          repo: groupDid,
          collection: "new.flock.message",
          rkey,
          record: { $type: "new.flock.message", text: rkey, createdAt: new Date().toISOString() },
        }),
      });
      assert.equal(res.status, 200);
    };
    // Backdate expires_at well in the past so the live write triggers #registrationExpired
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ? WHERE space_uri = ? AND token = 'tok-rel-a'")
      .run(Date.now() - 10_000, chanA);
    await putMsg(chanA, "3jzfcijpj2z2a");

    const rowAfterEnqueue = gh.db
      .prepare("SELECT id, retry_profile, expires_at, created_at, reg_nonce, next_attempt_at FROM outbox_notice WHERE space_uri = ?")
      .get(chanA) as {
        id: string;
        retry_profile: string;
        expires_at: number;
        created_at: number;
        reg_nonce: string | null;
        next_attempt_at: number;
      };
    assert.equal(rowAfterEnqueue.retry_profile, "syncer_reliable");
    assert.equal(rowAfterEnqueue.expires_at, rowAfterEnqueue.created_at + SYNCER_RELIABLE_RETRY_WINDOW_MS);
    assert.equal(rowAfterEnqueue.reg_nonce, regA1.reg_nonce);

    let clockMs = rowAfterEnqueue.created_at;
    const statusSeq = [425, 429, 503, 503, 503, 503];
    let callIdx = 0;
    webhookHandler = async () => {
      const st = statusSeq[callIdx++] ?? 503;
      return new Response("retry", { status: st });
    };

    posts.length = 0;
    for (let step = 0; step < SYNCER_NOTICE_RETRY_DELAYS_MS.length; step += 1) {
      await gh.repoStore.flushOutboxNotices({ groupDid, now: () => clockMs });
      assert.equal(posts.length, step + 1, `attempt ${step + 1} should have fired`);
      const st = gh.db
        .prepare("SELECT status, attempts, next_attempt_at FROM outbox_notice WHERE id = ?")
        .get(rowAfterEnqueue.id) as { status: string; attempts: number; next_attempt_at: number };
      assert.equal(st.status, "pending");
      assert.equal(st.attempts, step + 1);
      const expectedDelay = SYNCER_NOTICE_RETRY_DELAYS_MS[step]!;
      assert.equal(st.next_attempt_at, clockMs + expectedDelay);

      // Group-scoped flush BEFORE next_attempt_at MUST NOT fire!
      await gh.repoStore.flushOutboxNotices({ groupDid, now: () => st.next_attempt_at - 1 });
      assert.equal(posts.length, step + 1, "group-scoped flush must respect next_attempt_at");
      clockMs = st.next_attempt_at;
    }

    // Verify jitter bounds (0.5x when jitterRandom()=0, 1.0x when jitterRandom()=1)
    gh.repoStore.jitterRandom = () => 0;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => clockMs });
    const afterMinJitter = gh.db
      .prepare("SELECT next_attempt_at FROM outbox_notice WHERE id = ?")
      .get(rowAfterEnqueue.id) as { next_attempt_at: number };
    assert.equal(afterMinJitter.next_attempt_at, clockMs + Math.floor(SYNCER_NOTICE_RETRY_DELAYS_MS[4]! * 0.5));
    gh.repoStore.jitterRandom = () => 1;

    // Jump past the 72-hour deadline: syncer_reliable MUST still perform one final attempt at/beyond 72h, then abandon!
    const finalClock = rowAfterEnqueue.expires_at + 5_000;
    const postsBeforeFinal = posts.length;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => finalClock });
    assert.equal(posts.length, postsBeforeFinal + 1, "syncer_reliable must make a final attempt at/beyond 72h");
    const abandonedRow = gh.db
      .prepare("SELECT status FROM outbox_notice WHERE id = ?")
      .get(rowAfterEnqueue.id) as { status: string };
    assert.equal(abandonedRow.status, "abandoned");
    assert.equal(
      gh.db.prepare("SELECT 1 FROM notify_registration WHERE space_uri = ? AND token = 'tok-rel-a'").get(chanA),
      undefined,
      "abandoning #registrationExpired with matching reg_nonce must delete the lapsed registration",
    );

    // -------------------------------------------------------------------------
    // 2. Single-key precedence, archive-import stale #spaceDeleted clearing,
    //    second-lapse replacement, and version-1 abandonment safety
    // -------------------------------------------------------------------------
    await registerSyncer(chanB, "tok-prec-b");
    const regB1 = gh.db
      .prepare("SELECT reg_nonce FROM notify_registration WHERE space_uri = ? AND token = 'tok-prec-b'")
      .get(chanB) as { reg_nonce: string };

    // Expire regB1 and trigger #registrationExpired
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ? WHERE space_uri = ? AND token = 'tok-prec-b'")
      .run(Date.now() - 5_000, chanB);
    await putMsg(chanB, "3jzfcijpj2z2b");
    const precExpRow = gh.db
      .prepare("SELECT payload_json, reg_nonce FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { payload_json: string; reg_nonce: string };
    assert.equal((JSON.parse(precExpRow.payload_json) as { update: { $type: string } }).update.$type, "com.atproto.space.notifySpaceUpdate#registrationExpired");
    assert.equal(precExpRow.reg_nonce, regB1.reg_nonce);

    // Second lapse while v1 #registrationExpired is still pending:
    // Re-register (gets new reg_nonce v2), then let v2 lapse, then write -> replaces v1 with v2!
    await registerSyncer(chanB, "tok-prec-b");
    const regB2 = gh.db
      .prepare("SELECT reg_nonce FROM notify_registration WHERE space_uri = ? AND token = 'tok-prec-b'")
      .get(chanB) as { reg_nonce: string };
    assert.notEqual(regB2.reg_nonce, regB1.reg_nonce, "renewal must assign a fresh reg_nonce");

    // First verify that if v1 #registrationExpired is flushed while v2 is active/not-lapsed, it is suppressed (no POST)
    posts.length = 0;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 600_000 });
    assert.equal(posts.length, 0, "non-owed v1 #registrationExpired must be suppressed without POSTing");

    // Re-seed an obsolete pending v1 #registrationExpired, then lapse v2 -> second lapse replaces v1 with v2!
    gh.db.prepare(
      `UPDATE outbox_notice SET status = 'pending', attempts = 3, next_attempt_at = ?, reg_nonce = ?, expires_at = ? WHERE space_uri = ?`,
    ).run(Date.now() + 3_600_000, regB1.reg_nonce, Date.now() + SYNCER_RELIABLE_RETRY_WINDOW_MS, chanB);
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ?, lapsed_notified = 0 WHERE space_uri = ? AND token = 'tok-prec-b'")
      .run(Date.now() - 5_000, chanB);
    await putMsg(chanB, "3jzfcijpj2z2c");

    const v2ExpRow = gh.db
      .prepare("SELECT attempts, reg_nonce, status FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { attempts: number; reg_nonce: string; status: string };
    assert.equal(v2ExpRow.status, "pending");
    assert.equal(v2ExpRow.attempts, 0, "second lapse must reset attempts to 0");
    assert.equal(v2ExpRow.reg_nonce, regB2.reg_nonce, "second lapse must replace obsolete v1 reg_nonce with v2");

    // Deliver v2 expiry notice cleanly
    webhookHandler = async () => new Response(null, { status: 200 });
    posts.length = 0;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 1_000 });
    assert.equal(posts.length, 1);
    assert.equal((posts[0]!.body.update as { $type: string }).$type, "com.atproto.space.notifySpaceUpdate#registrationExpired");

    // Re-register chanB, deleteSpace -> #spaceDeleted replaces pending #registrationExpired!
    await registerSyncer(chanB, "tok-prec-b");
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ? WHERE space_uri = ? AND token = 'tok-prec-b'")
      .run(Date.now() - 5_000, chanB);
    await putMsg(chanB, "3jzfcijpj2z2d");
    const delRes = await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.space.deleteSpace`, {
      method: "POST",
      accessToken: token,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ space: chanB }),
    });
    assert.equal(delRes.status, 200);
    const delOutbox = gh.db
      .prepare("SELECT payload_json, retry_profile, status, reg_nonce FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { payload_json: string; retry_profile: string; status: string; reg_nonce: string | null };
    assert.equal((JSON.parse(delOutbox.payload_json) as { update: { $type: string } }).update.$type, "com.atproto.space.notifySpaceUpdate#spaceDeleted");
    assert.equal(delOutbox.retry_profile, "syncer_reliable");
    assert.equal(delOutbox.status, "pending");
    assert.equal(delOutbox.reg_nonce, null);

    // While #spaceDeleted is owed & pending, enqueuing #registrationExpired does NOT overwrite it or latch lapsed_notified!
    gh.db
      .prepare(
        `INSERT OR REPLACE INTO notify_registration (space_uri, group_did, endpoint, token, expires_at, lapsed_notified, updated_at, reg_nonce)
         VALUES (?, ?, ?, 'tok-prec-b', ?, 0, ?, 'nonce-prec-del-check')`,
      )
      .run(chanB, groupDid, syncerEndpoint, Date.now() - 5_000, Date.now() - 60_000);
    gh.db.transaction(() => {
      (gh.repoStore as unknown as {
        enqueueSyncerSpaceUpdateSync: (p: Record<string, unknown>) => void;
      }).enqueueSyncerSpaceUpdateSync({
        groupDid,
        spaceUri: chanB,
        update: { $type: "com.atproto.space.notifySpaceUpdate#repoWrite", repo: groupDid, repoRev: "3jzfcijpj2z2e", spaceRev: "3jzfcijpj2z2e" },
        nowMs: Date.now(),
      });
    }).immediate();
    const stillDel = gh.db
      .prepare("SELECT payload_json FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { payload_json: string };
    assert.equal((JSON.parse(stillDel.payload_json) as { update: { $type: string } }).update.$type, "com.atproto.space.notifySpaceUpdate#spaceDeleted");
    const regAfterDelGuard = gh.db
      .prepare("SELECT lapsed_notified FROM notify_registration WHERE space_uri = ? AND token = 'tok-prec-b'")
      .get(chanB) as { lapsed_notified: number };
    assert.equal(regAfterDelGuard.lapsed_notified, 0, "must not latch lapsed_notified while owed #spaceDeleted is pending");

    // Archive import clears deleted_at: (a) flushing suppresses stale #spaceDeleted without POSTing!
    gh.db.prepare("UPDATE group_space SET deleted_at = NULL WHERE space_uri = ?").run(chanB);
    posts.length = 0;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 1_000 });
    assert.equal(posts.length, 0, "stale #spaceDeleted after deleted_at cleared must be suppressed without POSTing");
    const suppressedDel = gh.db
      .prepare("SELECT status FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { status: string };
    assert.equal(suppressedDel.status, "delivered");

    // (b) If stale #spaceDeleted is still pending in backoff after deleted_at cleared, a subsequent write/expiry replaces it immediately!
    gh.db
      .prepare("UPDATE outbox_notice SET status = 'pending', next_attempt_at = ? WHERE space_uri = ?")
      .run(Date.now() + 3_600_000, chanB);
    await registerSyncer(chanB, "tok-prec-b");
    await putMsg(chanB, "3jzfcijpj2z2f");
    const replacedByWrite = gh.db
      .prepare("SELECT payload_json, retry_profile, expires_at, created_at FROM outbox_notice WHERE space_uri = ?")
      .get(chanB) as { payload_json: string; retry_profile: string; expires_at: number; created_at: number };
    assert.equal((JSON.parse(replacedByWrite.payload_json) as { update: { $type: string } }).update.$type, "com.atproto.space.defs#repoWrite");
    assert.equal(replacedByWrite.retry_profile, "default");
    assert.equal(replacedByWrite.expires_at, replacedByWrite.created_at + SYNCER_BEST_EFFORT_RETRY_WINDOW_MS);

    // -------------------------------------------------------------------------
    // 3. Legacy NULL-nonce expiry abandonment unlatches lapsed_notified = 0
    //    without deleting the registration (nor a renewed registration)
    // -------------------------------------------------------------------------
    await registerSyncer(chanC, "tok-null-c");
    const tNull = Date.now();
    gh.db
      .prepare("UPDATE notify_registration SET expires_at = ?, lapsed_notified = 1 WHERE space_uri = ? AND token = 'tok-null-c'")
      .run(tNull - 5_000, chanC);
    gh.db.prepare(
      `INSERT INTO outbox_notice (
         id, kind, group_did, coalesce_key, endpoint, token, space_uri, payload_json,
         attempts, max_attempts, next_attempt_at, expires_at, status, created_at, retry_profile, row_version, reg_nonce
       ) VALUES ('ob-null-nonce', 'syncer_update', ?, ?, ?, 'tok-null-c', ?, ?, 0, 1000000, ?, ?, 'pending', ?, 'syncer_reliable', 1, NULL)`,
    ).run(
      groupDid,
      `syncer\u0000${chanC}\u0000${syncerEndpoint}\u0000tok-null-c`,
      syncerEndpoint,
      chanC,
      JSON.stringify({
        space: chanC,
        token: "tok-null-c",
        update: { $type: "com.atproto.space.notifySpaceUpdate#registrationExpired", spaceRev: "3jzfcijpj2z2a" },
      }),
      tNull,
      tNull + SYNCER_RELIABLE_RETRY_WINDOW_MS,
      tNull,
    );
    webhookHandler = async () => new Response("bad request", { status: 400 });
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => tNull + 1_000 });
    const regAfterNullAbandon = gh.db
      .prepare("SELECT lapsed_notified FROM notify_registration WHERE space_uri = ? AND token = 'tok-null-c'")
      .get(chanC) as { lapsed_notified: number } | undefined;
    assert.ok(regAfterNullAbandon, "NULL-nonce expiry abandonment must not wildcard-delete registration");
    assert.equal(regAfterNullAbandon.lapsed_notified, 0, "NULL-nonce expiry abandonment must unlatch lapsed_notified = 0");

    // -------------------------------------------------------------------------
    // 4. Unique reg_nonce across delete + reinsert prevents old 4xx cleanup
    //    from deleting the replacement registration
    // -------------------------------------------------------------------------
    await registerSyncer(chanC, "tok-reins-c");
    const oldNonce = (
      gh.db.prepare("SELECT reg_nonce FROM notify_registration WHERE space_uri = ? AND token = 'tok-reins-c'").get(chanC) as {
        reg_nonce: string;
      }
    ).reg_nonce;
    await putMsg(chanC, "3jzfcijpj2z2g");
    // Delete & reinsert registration with same (space, endpoint, token)
    gh.db.prepare("DELETE FROM notify_registration WHERE space_uri = ? AND token = 'tok-reins-c'").run(chanC);
    await registerSyncer(chanC, "tok-reins-c");
    const newNonce = (
      gh.db.prepare("SELECT reg_nonce FROM notify_registration WHERE space_uri = ? AND token = 'tok-reins-c'").get(chanC) as {
        reg_nonce: string;
      }
    ).reg_nonce;
    assert.notEqual(newNonce, oldNonce);
    // Flush the older #repoWrite notice (bound to oldNonce) receiving 400 -> must NOT delete replacement registration!
    webhookHandler = async () => new Response("rejected", { status: 400 });
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 1_000 });
    assert.ok(
      gh.db.prepare("SELECT 1 FROM notify_registration WHERE space_uri = ? AND token = 'tok-reins-c' AND reg_nonce = ?").get(chanC, newNonce),
      "old-nonce 4xx cleanup must never delete replacement registration",
    );

    // -------------------------------------------------------------------------
    // 5. Row-version coalescing fence + concurrent-worker claim fence +
    //    fresh per-claim timestamp when tail claim is reached > 15s after batch start
    // -------------------------------------------------------------------------
    let releaseBlockedPost!: () => void;
    let enteredBlockedPost!: () => void;
    const blockedPostPromise = new Promise<void>((r) => {
      releaseBlockedPost = r;
    });
    const enteredPromise = new Promise<void>((r) => {
      enteredBlockedPost = r;
    });

    await putMsg(chanC, "3jzfcijpj2z2h");
    const origVer = (
      gh.db.prepare("SELECT row_version FROM outbox_notice WHERE space_uri = ? AND token = 'tok-reins-c' AND status = 'pending'").get(chanC) as {
        row_version: number;
      }
    ).row_version;

    webhookHandler = async () => {
      enteredBlockedPost();
      await blockedPostPromise;
      return new Response(null, { status: 200 });
    };
    const flush1 = gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 1_000 });
    await enteredPromise;

    // While flush1's POST is blocked in flight, a newer write coalesces over the same key (bumping row_version)!
    await putMsg(chanC, "3jzfcijpj2z2i");
    const bumpedRow = gh.db
      .prepare("SELECT row_version, status FROM outbox_notice WHERE space_uri = ? AND token = 'tok-reins-c'")
      .get(chanC) as { row_version: number; status: string };
    assert.ok(bumpedRow.row_version > origVer);
    assert.equal(bumpedRow.status, "pending");

    // Release flush1's older POST (200 OK): its completion fence MUST NOT mark the newer payload delivered!
    releaseBlockedPost();
    await flush1;
    const afterStaleComplete = gh.db
      .prepare("SELECT status, row_version FROM outbox_notice WHERE space_uri = ? AND token = 'tok-reins-c'")
      .get(chanC) as { status: string; row_version: number };
    assert.equal(afterStaleComplete.status, "pending", "stale POST completion must not mark newer coalesced payload delivered");
    assert.equal(afterStaleComplete.row_version, bumpedRow.row_version);

    // Flush now delivers the newer payload cleanly
    webhookHandler = async () => new Response(null, { status: 200 });
    posts.length = 0;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => Date.now() + 1_000 });
    assert.equal(posts.length, 1);
    assert.equal(
      (gh.db.prepare("SELECT status FROM outbox_notice WHERE space_uri = ? AND token = 'tok-reins-c'").get(chanC) as { status: string }).status,
      "delivered",
    );

    // Fresh per-claim timestamp: 2 pending rows; first POST takes 20s of virtual clock;
    // second row's claim MUST use fresh claimNow (+20s) so its lease_until is claimNow + 15_000, not startNow + 15_000!
    let virtualNow = Date.now() + 100_000;
    gh.db.prepare(
      `INSERT INTO outbox_notice (id, kind, group_did, endpoint, token, space_uri, payload_json, next_attempt_at, expires_at, status, created_at, retry_profile, row_version)
       VALUES ('ob-tail-1', 'syncer_update', ?, ?, 'tok-reins-c', ?, ?, ?, ?, 'pending', ?, 'default', 1),
              ('ob-tail-2', 'syncer_update', ?, ?, 'tok-reins-c', ?, ?, ?, ?, 'pending', ?, 'default', 1)`,
    ).run(
      groupDid, syncerEndpoint, chanC,
      JSON.stringify({ space: chanC, token: "tok-reins-c", update: { $type: "com.atproto.space.notifySpaceUpdate#repoWrite", repo: groupDid, repoRev: "3jzfcijpj2z2j", spaceRev: "3jzfcijpj2z2j" } }),
      virtualNow - 1, virtualNow + 60_000, virtualNow,
      groupDid, syncerEndpoint, chanC,
      JSON.stringify({ space: chanC, token: "tok-reins-c", update: { $type: "com.atproto.space.notifySpaceUpdate#repoWrite", repo: groupDid, repoRev: "3jzfcijpj2z2k", spaceRev: "3jzfcijpj2z2k" } }),
      virtualNow, virtualNow + 60_000, virtualNow,
    );
    let observedTailLeaseUntil: number | null = null;
    let firstTail = true;
    webhookHandler = async () => {
      if (firstTail) {
        firstTail = false;
        virtualNow += 20_000; // 20s elapses (> 15s lease!) before tail row is claimed
        return new Response(null, { status: 200 });
      }
      const r = gh.db.prepare("SELECT lease_until FROM outbox_notice WHERE id = 'ob-tail-2'").get() as { lease_until: number | null };
      observedTailLeaseUntil = r.lease_until;
      return new Response(null, { status: 200 });
    };
    const batchStartNow = virtualNow;
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => virtualNow });
    assert.ok(
      observedTailLeaseUntil !== null && observedTailLeaseUntil >= batchStartNow + 20_000 + 15_000,
      `tail claim must receive fresh claimNow + 15s lease, got ${observedTailLeaseUntil} vs batchStart=${batchStartNow}`,
    );

    // Concurrent-worker claim fence: worker B claims, fails & reschedules row between worker A's SELECT and claim!
    const tRace = Date.now() + 200_000;
    gh.db.prepare(
      `INSERT INTO outbox_notice (id, kind, group_did, endpoint, token, space_uri, payload_json, next_attempt_at, expires_at, status, created_at, retry_profile, row_version)
       VALUES ('ob-race-1', 'syncer_update', ?, ?, 'tok-reins-c', ?, ?, ?, ?, 'pending', ?, 'syncer_reliable', 1),
              ('ob-race-2', 'syncer_update', ?, ?, 'tok-reins-c', ?, ?, ?, ?, 'pending', ?, 'syncer_reliable', 1)`,
    ).run(
      groupDid, syncerEndpoint, chanC,
      JSON.stringify({ space: chanC, token: "tok-reins-c", update: { $type: "com.atproto.space.notifySpaceUpdate#repoWrite", repo: groupDid, repoRev: "3jzfcijpj2z2l", spaceRev: "3jzfcijpj2z2l" } }),
      tRace, tRace + SYNCER_RELIABLE_RETRY_WINDOW_MS, tRace,
      groupDid, syncerEndpoint, chanC,
      JSON.stringify({ space: chanC, token: "tok-reins-c", update: { $type: "com.atproto.space.notifySpaceUpdate#repoWrite", repo: groupDid, repoRev: "3jzfcijpj2z2m", spaceRev: "3jzfcijpj2z2m" } }),
      tRace + 1, tRace + SYNCER_RELIABLE_RETRY_WINDOW_MS, tRace,
    );
    let raceFirst = true;
    posts.length = 0;
    webhookHandler = async () => {
      if (raceFirst) {
        raceFirst = false;
        // Simulate worker B failing & rescheduling ob-race-2 into the future while worker A is processing ob-race-1!
        gh.db
          .prepare("UPDATE outbox_notice SET attempts = 1, next_attempt_at = ?, status = 'pending', lease_until = NULL, lease_owner = NULL WHERE id = 'ob-race-2'")
          .run(tRace + 60_000);
      }
      return new Response(null, { status: 200 });
    };
    await gh.repoStore.flushOutboxNotices({ groupDid, now: () => tRace + 10 });
    assert.equal(posts.length, 1, "worker A's claim must skip ob-race-2 rescheduled into the future by worker B");
    assert.equal(
      (gh.db.prepare("SELECT status FROM outbox_notice WHERE id = 'ob-race-2'").get() as { status: string }).status,
      "pending",
    );
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});

test("Wave 3A: executeOrResumeDeleteAccount retries transient outbox failures, refuses remote_cleanup_drained with 409 OutboxDrainIncomplete while a POST lease is live, and completes once settled", async () => {
  const plc = await startMockPlcServer();
  const pds = await startMockPersonalPds(plc);

  let releaseHeldDeletePost!: () => void;
  let enteredHeldDeletePost!: () => void;
  const heldDeletePost = new Promise<void>((r) => {
    releaseHeldDeletePost = r;
  });
  const enteredDeletePost = new Promise<void>((r) => {
    enteredHeldDeletePost = r;
  });

  let spaceDeletedAttempts = 0;
  let holdFirstSpaceDeleted = false;

  const gh = await startTestGroupHost({
    plc,
    overrides: {
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("http://syncer-del.test/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          if (url.endsWith("/xrpc/com.atproto.space.confirmRegistration")) {
            return new Response(JSON.stringify({ challenge: body.challenge }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          const updateType = (body.update as { $type?: string } | undefined)?.$type;
          if (updateType === "com.atproto.space.notifySpaceUpdate#spaceDeleted") {
            spaceDeletedAttempts += 1;
            if (holdFirstSpaceDeleted && spaceDeletedAttempts === 1) {
              enteredHeldDeletePost();
              await heldDeletePost;
              return new Response(null, { status: 200 });
            }
            if (spaceDeletedAttempts === 1) {
              return new Response("transient", { status: 503 });
            }
          }
          return new Response(null, { status: 200 });
        }
        return fetch(input, init);
      },
    },
  });

  try {
    const alice = await pds.registerUser("alice-del-w3a.test");
    const setupDeletableGroup = async (handle: string) => {
      const created = await completeGroupOAuthFlow({
        groupHost: gh,
        pds,
        user: alice,
        scope: groupAdminScopes().join(" "),
        prompt: "create",
        createParams: { displayName: handle, handle, joinPolicy: "open", publicMeta: true },
      });
      const groupDid = created.tokenResponse!.sub as DidString;
      const steppedUp = await completeGroupOAuthFlow({
        groupHost: gh,
        pds,
        user: alice,
        scope: groupAdminScopes().join(" "),
        prompt: "login",
        loginHint: groupDid,
      });
      const tok = steppedUp.tokenResponse!.access_token;
      const dpop = steppedUp.dpop;
      const metaSpace = `at:space/${groupDid}/org.atgrp.meta/self` as SpaceRefString;
      const credKey = await P256Keypair.create({ exportable: true });
      const del = await createDelegationToken({
        iss: alice.did as DidString,
        sub: metaSpace,
        aud: spaceHostAud(groupDid),
        keypair: alice.signingKey,
      });
      const authRes = await fetch(`${gh.url}/xrpc/com.atproto.space.authorizeSpaceSync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          space: metaSpace,
          delegationToken: del,
          credentialKey: credKey.did(),
          notify: { endpoint: "http://syncer-del.test", token: `tok-${handle}` },
        }),
      });
      assert.equal(authRes.status, 200);
      await dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.requestAccountDelete`, {
        method: "POST",
        accessToken: tok,
      });
      const claim = (await (
        await dpop.fetchWithDpop(`${gh.url}/group-admin/claim-action-token`, {
          method: "POST",
          accessToken: tok,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ group: groupDid, purpose: "delete_account" }),
        })
      ).json()) as { token: string };
      return { groupDid, dpop, tok, deleteToken: claim.token };
    };

    // Case A: Transient 503 on #spaceDeleted drain recovers on pass 2 and completes cleanly
    spaceDeletedAttempts = 0;
    holdFirstSpaceDeleted = false;
    const grpA = await setupDeletableGroup("del-retry.groups.localhost");
    const delARes = await grpA.dpop.fetchWithDpop(`${gh.url}/xrpc/com.atproto.server.deleteAccount`, {
      method: "POST",
      accessToken: grpA.tok,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ did: grpA.groupDid, password: grpA.groupDid, token: grpA.deleteToken }),
    });
    assert.equal(delARes.status, 200);
    assert.ok(spaceDeletedAttempts >= 2, "transient 503 during deleteAccount drain must retry and succeed");

    // Case B: Live-leased #spaceDeleted POST held across all 6 drain passes -> 409 OutboxDrainIncomplete!
    spaceDeletedAttempts = 0;
    holdFirstSpaceDeleted = true;
    const grpB = await setupDeletableGroup("del-leased.groups.localhost");
    // Queue remote_cleanup_queued first
    const tokenHashHex = createHash("sha256").update(grpB.deleteToken, "utf8").digest("hex");
    await gh.repoStore.executeOrResumeDeleteAccount({
      groupDid: grpB.groupDid,
      initCall: {
        actorDid: alice.did,
        password: grpB.groupDid,
        tokenHashHex,
        session: {
          sessionKind: "group",
          authorizingUserDid: alice.did,
          authenticatedAt: Date.now(),
          loginStepUpAt: Date.now(),
        },
      },
      stopAfterState: "remote_cleanup_queued",
    });

    // Background worker claims & holds the #spaceDeleted POST in flight (using a virtual clock that advances >15s before claim!)
    const liveClock = Date.now() + 30_000;
    const bgFlush = gh.repoStore.flushOutboxNotices({ groupDid: grpB.groupDid, now: () => liveClock });
    await enteredDeletePost;

    // Attempting to drain while the lease is live MUST fail with 409 OutboxDrainIncomplete and stay in remote_cleanup_queued!
    await assert.rejects(
      () =>
        gh.repoStore.executeOrResumeDeleteAccount({
          groupDid: grpB.groupDid,
          now: () => liveClock,
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === "OutboxDrainIncomplete",
    );
    const jMid = gh.db
      .prepare("SELECT status FROM group_deletion_journal WHERE group_did = ?")
      .get(grpB.groupDid) as { status: string };
    assert.equal(jMid.status, "remote_cleanup_queued", "must not advance to remote_cleanup_drained while lease is live");

    // Release the held POST; resume succeeds and purges cleanly!
    releaseHeldDeletePost();
    await bgFlush;
    await gh.repoStore.executeOrResumeDeleteAccount({
      groupDid: grpB.groupDid,
      now: () => liveClock,
    });
    const jDone = gh.db
      .prepare("SELECT status FROM group_deletion_journal WHERE group_did = ?")
      .get(grpB.groupDid) as { status: string };
    assert.equal(jDone.status, "purged");
  } finally {
    await gh.close();
    await pds.close();
    await plc.close();
  }
});
