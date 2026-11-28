import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, beforeEach } from "node:test";
import { SpaceCredentialError } from "@flock/protocol/atproto/space-credential-core";
import { XrpcError } from "@flock/protocol/atproto/xrpc";
import {
  appInboxUri,
  channelUri,
  groupMembersUri,
  groupMetaUri,
  inboxUri,
  subjectKey,
  tasksSpaceUri,
  workspaceUri,
} from "@flock/protocol/keys";
import { COLLECTION, ATGRP_POLICY, SPACE_TYPE } from "@flock/protocol/nsids";
import { closeDb, getRawDb } from "../lib/db";
import type { SpaceNotifyTarget } from "../atproto/space-credential";
import { parseWorkspaceRef, type OperatorActor } from "./actor";
import { AUTHORITY_SUSPENDED_BACKOFF_MS, resetAuthoritySuspensionForTests } from "./authority-suspension";
import { isRegisteredSpace, mayFollow, type MemberAccessDeps } from "./member-access";
import {
  advanceSpaceRev,
  purgeSpaceNotifications,
  readNotices,
  recordOperatorWebhookWrite,
  recordWriteNotification,
} from "./notices";
import {
  afterOperation,
  computeRenewWithinMs,
  FIRST_RETRY_MS,
  flushPendingRenewals,
  handleRegistrationExpiredNotice,
  handleSpaceDeletedNotice,
  IDLE_REGISTRATION_WINDOW_MS,
  IDLE_SAFETY_RENEW_MS,
  isParkEligible,
  LONGEST_RETRY_MS,
  refreshWorkspaceRegistrations,
  registrationDeps,
  registrationProblems,
  registerSpace,
  renewSpaceRegistration,
  RENEWAL_CLAIM_LEASE_MS,
  RENEW_WITHIN_MS,
  sweepDueRegistrations,
  sweepRegistrations,
  unregisterSpace,
  type RegistrationOutcome,
  type SweepDeps,
} from "./registrations";
import { authenticateSpaceWebhook } from "./space-notification";
import { fakeGroupHost, plcDid } from "./testing/fake-group-session";

const DIRECTORY = mkdtempSync(join(tmpdir(), "slack-registrations-test-"));
const SERVICE_REF = "did:web:operator.test#atproto_flock_operator";
process.env.DATABASE_PATH = join(DIRECTORY, "registrations.db");
process.env.AUTH_ENCRYPTION_KEY = "66".repeat(32);
process.env.APP_URL = "http://127.0.0.1:3000";
process.env.OPERATOR_URL = "http://127.0.0.1:3001";
process.env.GROUP_HOST_URL = "http://127.0.0.1:3004";
process.env.OPERATOR_SERVICE_REF = SERVICE_REF;
after(() => {
  closeDb();
  rmSync(DIRECTORY, { recursive: true, force: true });
});
beforeEach(() => {
  resetAuthoritySuspensionForTests();
  for (const table of [
    "notification_registration",
    "notification_registration_archive",
    "notification_registration_failure",
    "space_notification",
    "oauth_request_lock",
    "workspace_lock",
  ]) {
    getRawDb().prepare(`DELETE FROM ${table}`).run();
  }
});

const GROUP = plcDid("groupreg");
const ADMIN = plcDid("adminreg");
const META = groupMetaUri(GROUP);
const MEMBERS = groupMembersUri(GROUP);
const WORKSPACE = workspaceUri(GROUP);
const INBOX = inboxUri(GROUP);
const GENERAL = channelUri(GROUP, "general");
const RANDOM = channelUri(GROUP, "random");
const TEN_MIN = 10 * 60 * 1000;
const baseGroup = await fakeGroupHost(GROUP, { creatorDid: ADMIN });
const { session } = baseGroup;
const actor: OperatorActor = {
  did: ADMIN,
  session,
  workspace: parseWorkspaceRef(WORKSPACE),
  canRecoverOperations: true,
};

type RegistrationRow = {
  expires_at: number;
  renew_at: number;
  token: string;
  last_space_rev: string | null;
  workspace_uri: string | null;
  generation: number;
  last_activity_at: number;
  dormant_at: number | null;
  ttl_ms: number;
  renew_lease_owner: string | null;
  renew_lease_until: number | null;
};

const registrationRow = (space: string): RegistrationRow | undefined =>
  getRawDb()
    .prepare(
      `SELECT expires_at, renew_at, token, last_space_rev, workspace_uri, generation,
              last_activity_at, dormant_at, ttl_ms, renew_lease_owner, renew_lease_until
       FROM notification_registration WHERE service_ref=? AND space_uri=?`,
    )
    .get(SERVICE_REF, space) as RegistrationRow | undefined;

const expiry = (space: string): number | undefined => registrationRow(space)?.expires_at;

function authority(start = Date.UTC(2026, 10, 10), ttlMs = TEN_MIN, groupDid = GROUP, wsUri = WORKSPACE) {
  const clock = { now: start };
  const registered: string[] = [];
  const notifyCalls: Array<{ space: string; notify: SpaceNotifyTarget }> = [];
  const failing = new Map<string, () => Error>();
  const spaceRevs = new Map<string, string>();
  let grantCalls = 0;
  let confirmDeletedResult: boolean | (() => Promise<boolean>) = false;

  const deps: SweepDeps = {
    register: async (_session, space, notify): Promise<RegistrationOutcome> => {
      assert.deepEqual(
        authenticateSpaceWebhook(space, notify.token),
        { kind: "operator" },
        "placeholder token must be staged in SQLite BEFORE authorizeSpaceSync runs so synchronous confirmRegistration succeeds",
      );
      notifyCalls.push({ space, notify });
      const fail = failing.get(space);
      if (fail) throw fail();
      registered.push(space);
      const rev = spaceRevs.get(space);
      return {
        expiresAt: clock.now + ttlMs,
        ttlMs,
        ...(rev !== undefined ? { spaceRev: rev } : {}),
      };
    },
    confirmSpaceDeleted: async () => {
      if (typeof confirmDeletedResult === "function") return confirmDeletedResult();
      return confirmDeletedResult;
    },
    now: () => clock.now,
    workspaces: () => [{ authorityDid: groupDid, uri: wsUri }],
    grant: async () => {
      grantCalls += 1;
      return session;
    },
    activeSpaces: async () => [WORKSPACE, INBOX, GENERAL],
  };

  return {
    deps,
    clock,
    registered,
    notifyCalls,
    failing,
    spaceRevs,
    get grantCalls() {
      return grantCalls;
    },
    resetGrantCalls() {
      grantCalls = 0;
    },
    setConfirmDeleted(value: boolean | (() => Promise<boolean>)) {
      confirmDeletedResult = value;
    },
  };
}

test("registerSpace stages placeholder token before authorizeSpaceSync, persists renew_at, and reuses the exact same token across renewals", async () => {
  const { deps, clock, notifyCalls } = authority();
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);

  const first = registrationRow(GENERAL)!;
  assert.equal(first.expires_at, clock.now + TEN_MIN);
  assert.equal(first.renew_at, clock.now + TEN_MIN - computeRenewWithinMs(TEN_MIN));
  assert.equal(first.renew_at, clock.now + 7 * 60_000, "10-minute TTL renews 3 minutes before expiry");
  assert.ok(first.token.length >= 43, "32-byte base64url random token");
  assert.equal(notifyCalls[0]?.notify.endpoint, "http://localhost:3001");

  const shortAuth = authority(clock.now + 8 * 60_000, 60_000);
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, shortAuth.deps), true);
  const second = registrationRow(GENERAL)!;
  assert.equal(second.token, first.token, "exact same token reused on renewal — zero token rotation");
  assert.equal(second.renew_at, second.expires_at - 18_000, "30% renew margin for short 60s TTL");
  assert.equal(shortAuth.notifyCalls[0]?.notify.token, first.token);
});

test("a completed operation registers created spaces; transient or 401 AccountTakedown failure retains staged token and backs off 15s -> 30s -> 60s -> 120s", async () => {
  const { deps, clock, failing, notifyCalls } = authority();
  failing.set(GENERAL, () => Object.assign(new Error("host text that must not be stored"), { name: "XRPCError", status: 503 }));

  await afterOperation(actor, { createsSpaces: () => [WORKSPACE, INBOX, GENERAL] }, { kind: "bootstrapWorkspace" }, { state: "completed" }, deps);
  assert.ok(expiry(WORKSPACE)! > 0 && expiry(INBOX)! > 0);
  assert.equal(expiry(GENERAL), 0, "staged placeholder row remains at expires_at = 0 while retrying");
  const stagedToken = registrationRow(GENERAL)!.token;
  assert.ok(stagedToken.length > 0);

  const [firstProblem] = registrationProblems(WORKSPACE, deps.now());
  assert.deepEqual([firstProblem!.space, firstProblem!.failures, firstProblem!.error], [GENERAL, 1, "XRPCError 503"]);
  assert.equal(firstProblem!.expiredAt, undefined, "staged expires_at=0 placeholder is not reported as lapsed");
  assert.equal(Date.parse(firstProblem!.nextAttemptAt!) - clock.now, FIRST_RETRY_MS);

  failing.set(GENERAL, () => new XrpcError(401, "Account is takendown", "AccountTakedown"));
  const backoffs: number[] = [FIRST_RETRY_MS];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await registerSpace(session, WORKSPACE, GENERAL, deps);
    backoffs.push(Date.parse(registrationProblems(WORKSPACE, clock.now)[0]!.nextAttemptAt!) - clock.now);
  }
  assert.deepEqual(backoffs, [15_000, 30_000, 60_000, 120_000, LONGEST_RETRY_MS]);
  assert.equal(registrationRow(GENERAL)?.token, stagedToken, "staged token is retained across AccountTakedown failures");

  failing.delete(GENERAL);
  clock.now += LONGEST_RETRY_MS;
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);
  assert.equal(notifyCalls.at(-1)?.notify.token, stagedToken);
  assert.deepEqual(registrationProblems(WORKSPACE, clock.now), []);
});

test("SpaceDeleted during initial staging deletes the placeholder row; SpaceDeleted on an existing space purges its state", async () => {
  const { deps, failing } = authority();
  failing.set(GENERAL, () => new SpaceCredentialError("Space was deleted", 410, "SpaceDeleted"));
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), false);
  assert.equal(registrationRow(GENERAL), undefined, "placeholder row deleted on initial SpaceDeleted");
  assert.deepEqual(registrationProblems(WORKSPACE, deps.now()), []);

  assert.equal(await registerSpace(session, WORKSPACE, RANDOM, deps), true);
  recordWriteNotification({ space: RANDOM, repo: plcDid("writer"), repoRev: "3kabcdefghij2" });
  failing.set(RANDOM, () => new SpaceCredentialError("Space was deleted", 410, "SpaceDeleted"));
  assert.equal(await registerSpace(session, WORKSPACE, RANDOM, deps), false);
  assert.equal(registrationRow(RANDOM), undefined);
  assert.equal(isRegisteredSpace(RANDOM), false);
});

test("authorizeSpaceSync.spaceRev gap catch-up emits a space_notification wake only when spaceRev advances", async () => {
  const { deps, spaceRevs } = authority();
  spaceRevs.set(GENERAL, "3kabcdefghij2");
  const startHead = readNotices([]).head;

  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);
  assert.equal(registrationRow(GENERAL)?.last_space_rev, "3kabcdefghij2");
  const afterInitHead = readNotices([]).head;
  assert.equal(afterInitHead, startHead + 1);

  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);
  assert.equal(readNotices([]).head, afterInitHead, "unchanged spaceRev emits no duplicate wake");

  spaceRevs.set(GENERAL, "3kabcdefghij5");
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);
  assert.equal(registrationRow(GENERAL)?.last_space_rev, "3kabcdefghij5");
  assert.equal(readNotices([{ space: GENERAL, after: afterInitHead }]).changed.length, 1);
});

test("an operation that did not complete registers nothing, and an archived channel drops its registration, notices, and webhook acceptance", async () => {
  const { deps, registered } = authority(Date.now());
  await afterOperation(actor, { createsSpaces: () => [GENERAL] }, { kind: "createChannel" }, { state: "pending" }, deps);
  assert.deepEqual(registered, []);

  await registerSpace(session, WORKSPACE, RANDOM, deps);
  const token = registrationRow(RANDOM)!.token;
  recordWriteNotification({ space: RANDOM, repo: plcDid("writer"), repoRev: "3kabcdefghij2" });
  assert.deepEqual(authenticateSpaceWebhook(RANDOM, token), { kind: "operator" });

  await afterOperation(actor, { archivesSpaces: () => [RANDOM] }, { kind: "archiveChannel" }, { state: "completed" }, deps);
  assert.throws(() => authenticateSpaceWebhook(RANDOM, token));
  assert.equal(registrationRow(RANDOM), undefined);
  assert.equal((getRawDb().prepare("SELECT count(*) AS count FROM space_notification WHERE space_uri=?").get(RANDOM) as { count: number }).count, 0);
});

test("sweepDueRegistrations does zero grant restores and zero PDS calls when nothing is due, upgrades migrated token='' rows, and bounds concurrency to 4", async () => {
  const auth = authority();
  const { deps, clock, registered, resetGrantCalls } = auth;
  await registerSpace(session, WORKSPACE, WORKSPACE, deps);
  await registerSpace(session, WORKSPACE, INBOX, deps);
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  registered.length = 0;
  resetGrantCalls();

  assert.deepEqual(await sweepDueRegistrations(deps), { registered: 0, failed: 0, skipped: [] });
  assert.equal(auth.grantCalls, 0);
  assert.deepEqual(registered, []);

  const legacyChannel = channelUri(GROUP, "legacy");
  getRawDb()
    .prepare("INSERT INTO notification_registration (service_ref, space_uri, expires_at, workspace_uri, token, renew_at) VALUES (?, ?, 0, ?, '', 0)")
    .run(SERVICE_REF, legacyChannel, WORKSPACE);
  assert.deepEqual(await sweepDueRegistrations(deps), { registered: 1, failed: 0, skipped: [] });
  assert.deepEqual(registered, [legacyChannel]);
  assert.ok(registrationRow(legacyChannel)!.token.length > 0);
  assert.equal(auth.grantCalls, 1, "restores authority grant once for the authority");

  let inFlight = 0;
  let maxInFlight = 0;
  const manySpaces = Array.from({ length: 10 }, (_, idx) => channelUri(GROUP, `c${idx}`));
  for (const sp of manySpaces) {
    getRawDb()
      .prepare("INSERT INTO notification_registration (service_ref, space_uri, expires_at, workspace_uri, token, renew_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(SERVICE_REF, sp, clock.now + 30_000, WORKSPACE, `tok-${sp}`, clock.now - 1);
  }
  resetGrantCalls();
  const baseRegister = deps.register;
  deps.register = async (sess, sp, notify) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((resolve) => setTimeout(resolve, 10));
    try {
      return await baseRegister(sess, sp, notify);
    } finally {
      inFlight -= 1;
    }
  };
  const [firstSweep, overlappingSweep] = await Promise.all([
    sweepDueRegistrations(deps),
    sweepDueRegistrations(deps),
  ]);
  assert.equal(overlappingSweep, null);
  assert.equal(firstSweep?.registered, 10);
  assert.equal(auth.grantCalls, 1);
  assert.ok(maxInFlight <= 4, `expected concurrency <= 4, saw ${maxInFlight}`);
});

test("handleRegistrationExpiredNotice marks renew_at=0, emits wake, and renews asynchronously with the same token", async () => {
  const { deps, clock, notifyCalls } = authority();
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  const originalToken = registrationRow(GENERAL)!.token;
  notifyCalls.length = 0;

  clock.now += 20 * 60_000;
  const beforeHead = readNotices([]).head;
  handleRegistrationExpiredNotice(GENERAL, "3kabcdefghij7", deps);
  await flushPendingRenewals();

  assert.equal(readNotices([]).head, beforeHead + 1, "emits wake row for the write that triggered expiry");
  const renewed = registrationRow(GENERAL)!;
  assert.equal(renewed.token, originalToken, "renews using the exact same token");
  assert.equal(renewed.last_space_rev, "3kabcdefghij7");
  assert.equal(renewed.expires_at, clock.now + TEN_MIN);
  assert.equal(notifyCalls.length, 1);
  assert.equal(notifyCalls[0]?.notify.token, originalToken);
});

test("handleSpaceDeletedNotice distinguishes deleted, live, blocked, and unavailable outcomes and fences against replacement registrations", async () => {
  const { deps, setConfirmDeleted } = authority();
  const memberDid = plcDid("memberreg");
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  recordWriteNotification({ space: GENERAL, repo: GROUP, repoRev: "3kabcdefghij2" });
  const access: MemberAccessDeps = {
    isRegistered: isRegisteredSpace,
    readMembers: async () => [{ did: memberDid, read: true, write: true }],
    now: () => 1_000,
  };
  assert.equal(await mayFollow(GENERAL, memberDid, access), true);

  setConfirmDeleted(false);
  assert.equal(await handleSpaceDeletedNotice(GENERAL, deps), "live");
  assert.ok(registrationRow(GENERAL));

  // Transient error -> "unavailable" (caller maps to 503 ServiceUnavailable so Group Host retries)
  setConfirmDeleted(async () => {
    throw new XrpcError(503, "Service unavailable", "ServiceUnavailable");
  });
  assert.equal(await handleSpaceDeletedNotice(GENERAL, deps), "unavailable");
  assert.ok(registrationRow(GENERAL), "state kept on transient 503");

  // Non-transient human-intervention errors -> "blocked" (recorded as failure problem, state intact)
  for (const err of [
    new XrpcError(400, "Repo takendown", "RepoTakendown"),
    new XrpcError(400, "Repo deactivated", "RepoDeactivated"),
  ]) {
    setConfirmDeleted(async () => {
      throw err;
    });
    assert.equal(await handleSpaceDeletedNotice(GENERAL, deps), "blocked");
    assert.ok(registrationRow(GENERAL), `state kept on ${err.code}`);
    assert.ok(registrationProblems(WORKSPACE, deps.now()).some((p) => p.space === GENERAL));
  }
  const savedGrant = deps.grant;
  deps.grant = async () => {
    throw Object.assign(new Error("no grant"), { name: "AuthorityReauthorizationRequiredError" });
  };
  assert.equal(await handleSpaceDeletedNotice(GENERAL, deps), "blocked");
  assert.ok(registrationRow(GENERAL));
  deps.grant = savedGrant;

  // Delayed-confirmation replacement fence: if a replacement registration (higher generation/new token) takes over,
  // an older webhook's expected (token, generation) MUST NOT purge the replacement!
  const snap = registrationRow(GENERAL)!;
  getRawDb()
    .prepare("UPDATE notification_registration SET generation = generation + 1, token = 'replacement-tok' WHERE space_uri = ?")
    .run(GENERAL);
  setConfirmDeleted(true);
  assert.equal(
    await handleSpaceDeletedNotice(GENERAL, deps, { expectedToken: snap.token, expectedGeneration: snap.generation }),
    "live",
    "stale expectedToken/expectedGeneration must not purge replacement registration",
  );
  assert.equal(registrationRow(GENERAL)?.token, "replacement-tok");

  // Confirm with matching (token, generation) -> "deleted" and purges atomically
  const replaced = registrationRow(GENERAL)!;
  assert.equal(
    await handleSpaceDeletedNotice(GENERAL, deps, { expectedToken: replaced.token, expectedGeneration: replaced.generation }),
    "deleted",
  );
  assert.equal(registrationRow(GENERAL), undefined);
  assert.equal(isRegisteredSpace(GENERAL), false);
  assert.equal((getRawDb().prepare("SELECT count(*) AS count FROM space_notification WHERE space_uri=?").get(GENERAL) as { count: number }).count, 0);
  assert.equal(await mayFollow(GENERAL, memberDid, access), false);
});

test("the discovery sweep registers missing or due spaces, leaves fresh ones, waits out failure backoff, and drops inactive spaces", async () => {
  const { deps, clock, registered, failing } = authority();
  await registerSpace(session, WORKSPACE, WORKSPACE, deps);
  clock.now += TEN_MIN - RENEW_WITHIN_MS + 1;
  await registerSpace(session, WORKSPACE, INBOX, deps);
  await registerSpace(session, WORKSPACE, RANDOM, deps);
  registered.length = 0;
  failing.set(GENERAL, () => new XrpcError(503, "outage", "ServiceUnavailable"));

  assert.deepEqual(await sweepRegistrations(deps), { registered: 1, failed: 1, skipped: [] });
  assert.deepEqual(registered, [WORKSPACE], "workspace was due; inbox was fresh; general failed; random dropped");
  assert.equal(registrationRow(RANDOM), undefined, "inactive channel registration dropped");

  failing.delete(GENERAL);
  clock.now += 31 * 60 * 1000;
  registered.length = 0;
  await sweepRegistrations(deps);
  assert.deepEqual(registered.sort(), [WORKSPACE, INBOX, GENERAL].sort());
  assert.deepEqual(registrationProblems(WORKSPACE, clock.now), []);
});

test("two operator processes do not run discovery sweep at once, and discovery runs at most every thirty minutes", async () => {
  const { deps, clock } = authority();
  const results = await Promise.all([sweepRegistrations(deps), sweepRegistrations(deps)]);
  assert.equal(results.filter((result) => result === null).length, 1);
  clock.now += 29 * 60 * 1000;
  assert.equal(await sweepRegistrations(deps), null);
  clock.now += 2 * 60 * 1000;
  assert.notEqual(await sweepRegistrations(deps), null);
});

test("hybrid renewal lifecycle: stays warm for 30m with zero token rotations, parks dormant with zero PDS/grant calls, wakes on #registrationExpired, and renews+reparks at 6h safety net", async () => {
  const auth = authority();
  const { deps, clock, notifyCalls, spaceRevs, resetGrantCalls } = auth;
  await sweepRegistrations(deps);
  const initialTokens = new Map([WORKSPACE, INBOX, GENERAL].map((sp) => [sp, registrationRow(sp)!.token]));

  const start = clock.now;
  let parkedAt: number | null = null;
  let callsAtPark = 0;
  let grantsAtPark = 0;

  // Drive the 60s due-renewal loop for 3+ hours
  while (clock.now - start < 3 * 60 * 60 * 1000 + 5 * 60 * 1000) {
    clock.now += 60_000;
    await sweepDueRegistrations(deps);
    const elapsed = clock.now - start;

    for (const space of [WORKSPACE, INBOX, GENERAL]) {
      const row = registrationRow(space)!;
      assert.equal(row.token, initialTokens.get(space), `${space} reuses its initial token`);
    }

    if (elapsed < IDLE_REGISTRATION_WINDOW_MS) {
      // During the 30-minute active warm window, registrations stay proactively renewed and unexpired
      for (const space of [WORKSPACE, INBOX, GENERAL]) {
        const row = registrationRow(space)!;
        assert.equal(row.dormant_at, null, `${space} stays warm before 30m idle`);
        assert.ok(row.expires_at > clock.now, `${space} remains unexpired while warm at +${elapsed / 60_000} min`);
      }
    } else if (parkedAt === null && registrationRow(GENERAL)!.dormant_at !== null) {
      parkedAt = clock.now;
      callsAtPark = notifyCalls.length;
      grantsAtPark = auth.grantCalls;
      for (const space of [WORKSPACE, INBOX, GENERAL]) {
        const row = registrationRow(space)!;
        assert.equal(row.dormant_at, parkedAt);
        assert.equal(row.renew_at, parkedAt + IDLE_SAFETY_RENEW_MS);
      }
    } else if (parkedAt !== null) {
      // While dormant: zero authorizeSpaceSync calls, zero grant restores, zero reported problems!
      assert.equal(notifyCalls.length, callsAtPark, "zero authorizeSpaceSync calls while dormant");
      assert.equal(auth.grantCalls, grantsAtPark, "zero grant restores while dormant");
      assert.deepEqual(registrationProblems(WORKSPACE, clock.now), [], "healthy dormant spaces report zero problems");
    }
  }
  assert.ok(parkedAt !== null, "idle workspace must park dormant once due after >= 30m idle");

  // Wake GENERAL immediately on #registrationExpired reusing the exact same token
  const beforeWakeCalls = notifyCalls.length;
  handleRegistrationExpiredNotice(GENERAL, "3kabcdefghij8", deps, initialTokens.get(GENERAL)!);
  await flushPendingRenewals();
  assert.equal(notifyCalls.length, beforeWakeCalls + 1);
  assert.equal(notifyCalls.at(-1)?.notify.token, initialTokens.get(GENERAL));
  const wokenGen = registrationRow(GENERAL)!;
  assert.equal(wokenGen.dormant_at, null, "#registrationExpired wakes space back to warm");
  assert.equal(wokenGen.expires_at, clock.now + TEN_MIN);

  // Advance to the 6-hour safety-net deadline for still-idle WORKSPACE & INBOX:
  // safety-net renewal emits wake on spaceRev advance and IMMEDIATELY re-parks when still idle!
  spaceRevs.set(WORKSPACE, "3kzzzzzzzzzz2");
  const headBeforeSafety = readNotices([]).head;
  resetGrantCalls();
  clock.now = parkedAt + IDLE_SAFETY_RENEW_MS;
  await sweepDueRegistrations(deps);
  assert.equal(readNotices([]).head, headBeforeSafety + 1, "safety-net renewal emits wake on spaceRev advance");
  const wsAfterSafety = registrationRow(WORKSPACE)!;
  assert.equal(wsAfterSafety.token, initialTokens.get(WORKSPACE));
  assert.equal(wsAfterSafety.dormant_at, clock.now, "still-idle space re-parks immediately after safety-net renewal");
  assert.equal(wsAfterSafety.renew_at, clock.now + IDLE_SAFETY_RENEW_MS);
});

test("a registration that ran out while the operator was down is reported meanwhile, and restored by the next sweep", async () => {
  const { deps, clock } = authority();
  await sweepRegistrations(deps);
  clock.now += 60 * 60 * 1000;
  assert.deepEqual(
    registrationProblems(WORKSPACE, clock.now).map((problem) => [problem.space, problem.failures, Boolean(problem.expiredAt)]).sort(),
    [[GENERAL, 0, true], [INBOX, 0, true], [WORKSPACE, 0, true]].sort(),
  );
  assert.deepEqual(await sweepDueRegistrations(deps), { registered: 3, failed: 0, skipped: [] });
  assert.deepEqual(registrationProblems(WORKSPACE, clock.now), []);
});

test("a workspace whose authority grant is gone is skipped by both sweeps and reported", async () => {
  const { deps, registered } = authority();
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  registered.length = 0;
  getRawDb().prepare("UPDATE notification_registration SET renew_at = 0 WHERE space_uri = ?").run(GENERAL);

  deps.grant = async () => {
    throw Object.assign(new Error("no grant"), { name: "AuthorityReauthorizationRequiredError" });
  };
  assert.deepEqual(await sweepDueRegistrations(deps), {
    registered: 0,
    failed: 0,
    skipped: [{ workspace: WORKSPACE, reason: "AuthorityReauthorizationRequiredError" }],
  });
  assert.deepEqual(await sweepRegistrations(deps), {
    registered: 0,
    failed: 0,
    skipped: [{ workspace: WORKSPACE, reason: "AuthorityReauthorizationRequiredError" }],
  });
  assert.deepEqual(registered, []);
});

test("registering does not wait on the workspace lock, and sweeps pause while admin mutations are paused", async () => {
  const { deps, registered } = authority(Date.now());
  getRawDb()
    .prepare("INSERT INTO workspace_lock (workspace, token, expires_at) VALUES (?, ?, ?)")
    .run(GROUP, "held-by-an-operation", Math.floor(Date.now() / 1000) + 600);
  const started = Date.now();
  assert.equal(await registerSpace(session, WORKSPACE, GENERAL, deps), true);
  assert.ok(Date.now() - started < 1_000);

  registered.length = 0;
  process.env.FLOCK_ADMIN_MUTATIONS_PAUSED = "true";
  try {
    assert.equal(await sweepDueRegistrations(deps), null);
    assert.equal(await sweepRegistrations(deps), null);
  } finally {
    delete process.env.FLOCK_ADMIN_MUTATIONS_PAUSED;
  }
  assert.deepEqual(registered, []);
});

test("a space registered while the discovery sweep reads the directory is not mistaken for one no longer active", async () => {
  const { deps } = authority();
  const created = channelUri(GROUP, "newch");
  deps.activeSpaces = async () => {
    await registerSpace(session, WORKSPACE, created, deps);
    return [WORKSPACE, INBOX, GENERAL];
  };
  await sweepRegistrations(deps);
  assert.ok(expiry(created)! > 0);
});

test("the feed knows a space the operator registered or failed to, for this operator's service only, and a deleted space's failure goes too", async () => {
  const { deps, failing } = authority(Date.now());
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  failing.set(RANDOM, () => new XrpcError(503, "outage", "ServiceUnavailable"));
  await registerSpace(session, WORKSPACE, RANDOM, deps);
  getRawDb()
    .prepare("INSERT INTO notification_registration (service_ref,space_uri,expires_at,workspace_uri,token,renew_at) VALUES (?,?,?,?,?,0)")
    .run("did:web:previous.test#atproto_flock_operator", INBOX, Date.now() + TEN_MIN, WORKSPACE, "other-tok");
  assert.deepEqual([GENERAL, RANDOM, INBOX, WORKSPACE].map(isRegisteredSpace), [true, true, false, false]);
  purgeSpaceNotifications(RANDOM);
  assert.equal(isRegisteredSpace(RANDOM), false);
  assert.deepEqual(registrationProblems(WORKSPACE, deps.now()), []);
});

async function createOpenSocialSpace(host: Awaited<ReturnType<typeof fakeGroupHost>>, spaceType: string, skey: string) {
  await host.selfClient.procedure("com.atproto.space.createSpace", {
    spaceType,
    skey,
    policy: {
      $type: ATGRP_POLICY,
      publicRead: false,
      unlisted: spaceType === SPACE_TYPE.appInbox,
      grants: [{ role: "member", read: true, write: true }],
    },
  });
}

test("after reconcileWorkspace, present unregistered active inboxes are registered and only registered inactive inboxes are unregistered", async () => {
  const gDid = plcDid("groupapp1");
  const host = await fakeGroupHost(gDid, { creatorDid: ADMIN });
  const wsUri = workspaceUri(gDid);
  await createOpenSocialSpace(host, SPACE_TYPE.workspace, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.inbox, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.channel, "general");

  const wsActor: OperatorActor = {
    did: ADMIN,
    session: host.session,
    workspace: parseWorkspaceRef(wsUri),
    canRecoverOperations: true,
  };
  const activeNew = plcDid("botnew");
  const activeAlready = plcDid("botalready");
  const activeMissing = plcDid("botmissing");
  const inactiveRegistered = plcDid("botgonereg");
  const inactiveUnregistered = plcDid("botgoneunreg");
  const nowIso = "2026-11-15T00:00:00.000Z";
  for (const [did, active] of [
    [activeNew, true],
    [activeAlready, true],
    [activeMissing, true],
    [inactiveRegistered, false],
    [inactiveUnregistered, false],
  ] as const) {
    await host.putRecord(wsUri, COLLECTION.appInstall, subjectKey(did), {
      subject: did,
      active,
      channels: [],
      installedBy: ADMIN,
      installedAt: nowIso,
      updatedAt: nowIso,
    });
  }
  const inboxNew = appInboxUri(gDid, "self", activeNew);
  const inboxAlready = appInboxUri(gDid, "self", activeAlready);
  const inboxGoneReg = appInboxUri(gDid, "self", inactiveRegistered);
  const inboxGoneUnreg = appInboxUri(gDid, "self", inactiveUnregistered);
  for (const uri of [inboxNew, inboxAlready, inboxGoneReg, inboxGoneUnreg]) {
    await createOpenSocialSpace(host, SPACE_TYPE.appInbox, uri.split("/").at(-1)!);
  }

  const { deps, registered } = authority(Date.now(), TEN_MIN, gDid, wsUri);
  await registerSpace(host.session, wsUri, inboxAlready, deps);
  await registerSpace(host.session, wsUri, inboxGoneReg, deps);
  registered.length = 0;

  await afterOperation(wsActor, {}, { kind: "reconcileWorkspace" }, { state: "completed" }, deps);
  assert.deepEqual(registered, [inboxNew]);
  assert.equal(isRegisteredSpace(inboxNew), true);
  assert.equal(isRegisteredSpace(inboxGoneReg), false);
});

test("the sweep keeps active present inboxes, drops inactive ones, raises no failure for missing ones, and renews core + modality spaces under an old grant", async () => {
  const gDid = plcDid("groupapp2");
  let rejectAppInboxScope = false;
  const host = await fakeGroupHost(gDid, {
    creatorDid: ADMIN,
    intercept: (method, target) =>
      rejectAppInboxScope && method === "com.atproto.space.getSpace" && target.space?.includes("/new.flock.app.inbox/")
        ? Response.json({ error: "ScopeMissingError", message: "missing scope" }, { status: 403 })
        : undefined,
  });
  const wsUri = workspaceUri(gDid);
  const inUri = inboxUri(gDid);
  const genUri = channelUri(gDid, "general");
  const metaUri = groupMetaUri(gDid);
  const memUri = groupMembersUri(gDid);
  await createOpenSocialSpace(host, SPACE_TYPE.workspace, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.inbox, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.channel, "general");
  await host.putRecord(wsUri, COLLECTION.directory, "general", {
    skey: "general",
    name: "general",
    visibility: "public",
  });

  const nowIso = "2026-11-15T00:00:00.000Z";
  const botPresent = plcDid("botpresent");
  const botMissing = plcDid("botmissing2");
  const botInactive = plcDid("botinactive");
  for (const [did, active] of [[botPresent, true], [botMissing, true], [botInactive, false]] as const) {
    await host.putRecord(wsUri, COLLECTION.appInstall, subjectKey(did), {
      subject: did,
      active,
      channels: [],
      installedBy: ADMIN,
      installedAt: nowIso,
      updatedAt: nowIso,
    });
  }
  const inboxPresent = appInboxUri(gDid, "self", botPresent);
  const inboxMissing = appInboxUri(gDid, "self", botMissing);
  const inboxInactive = appInboxUri(gDid, "self", botInactive);
  await createOpenSocialSpace(host, SPACE_TYPE.appInbox, inboxPresent.split("/").at(-1)!);
  await createOpenSocialSpace(host, SPACE_TYPE.appInbox, inboxInactive.split("/").at(-1)!);

  const { deps, clock, registered } = authority(Date.UTC(2026, 10, 10), TEN_MIN, gDid, wsUri);
  deps.grant = async () => host.session;
  deps.activeSpaces = registrationDeps.activeSpaces;
  await registerSpace(host.session, wsUri, inboxInactive, deps);
  registered.length = 0;

  assert.deepEqual(await sweepRegistrations(deps), { registered: 6, failed: 0, skipped: [] });
  assert.deepEqual(registered.sort(), [metaUri, memUri, wsUri, inUri, genUri, inboxPresent].sort());
  assert.equal(registered.includes(inboxMissing), false);
  assert.equal(isRegisteredSpace(inboxInactive), false);
  assert.deepEqual(registrationProblems(wsUri, clock.now), []);

  rejectAppInboxScope = true;
  clock.now += 31 * 60 * 1000;
  registered.length = 0;
  assert.deepEqual(await sweepRegistrations(deps), { registered: 5, failed: 0, skipped: [] });
  assert.deepEqual(registered.sort(), [metaUri, memUri, wsUri, inUri, genUri].sort());
});

test("reconcileWorkspace and sweep manage extension space registrations and tolerate ScopeMissingError during background sweep", async () => {
  const gDid = plcDid("groupext1");
  const tasksSpace = tasksSpaceUri(gDid, "self");
  let rejectTasksScope = false;
  const host = await fakeGroupHost(gDid, {
    creatorDid: ADMIN,
    intercept: (method, target) =>
      rejectTasksScope && method === "com.atproto.space.getSpace" && target.spaceType === "new.flock.ext.tasks"
        ? Response.json({ error: "ScopeMissingError", message: "missing tasks scope" }, { status: 403 })
        : undefined,
  });
  const wsUri = workspaceUri(gDid);
  const inUri = inboxUri(gDid);
  const genUri = channelUri(gDid, "general");
  const metaUri = groupMetaUri(gDid);
  const memUri = groupMembersUri(gDid);
  await createOpenSocialSpace(host, SPACE_TYPE.workspace, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.inbox, "self");
  await createOpenSocialSpace(host, SPACE_TYPE.channel, "general");
  await createOpenSocialSpace(host, SPACE_TYPE.tasks, tasksSpace.split("/").at(-1)!);
  await host.putRecord(wsUri, COLLECTION.directory, "general", {
    skey: "general",
    name: "general",
    visibility: "public",
  });

  const wsActor: OperatorActor = {
    did: ADMIN,
    session: host.session,
    workspace: parseWorkspaceRef(wsUri),
    canRecoverOperations: true,
  };
  const nowIso = "2026-11-16T00:00:00.000Z";
  await host.putRecord(wsUri, COLLECTION.extInstall, "tasks", {
    extId: "tasks",
    active: true,
    space: tasksSpace,
    cleanupComplete: false,
    enabledBy: ADMIN,
    enabledAt: nowIso,
    updatedAt: nowIso,
  });

  const { deps, clock, registered } = authority(Date.UTC(2026, 10, 10), TEN_MIN, gDid, wsUri);
  deps.grant = async () => host.session;
  deps.activeSpaces = registrationDeps.activeSpaces;

  await afterOperation(wsActor, {}, { kind: "reconcileWorkspace" }, { state: "completed" }, deps);
  assert.deepEqual(registered, [tasksSpace]);
  assert.equal(isRegisteredSpace(tasksSpace), true);

  registered.length = 0;
  clock.now += 31 * 60 * 1000;
  assert.deepEqual(await sweepRegistrations(deps), { registered: 6, failed: 0, skipped: [] });
  assert.deepEqual(registered.sort(), [metaUri, memUri, wsUri, inUri, genUri, tasksSpace].sort());

  rejectTasksScope = true;
  clock.now += 31 * 60 * 1000;
  registered.length = 0;
  assert.deepEqual(await sweepRegistrations(deps), { registered: 5, failed: 0, skipped: [] });
  assert.deepEqual(registered.sort(), [metaUri, memUri, wsUri, inUri, genUri].sort());

  rejectTasksScope = false;
  await host.putRecord(wsUri, COLLECTION.extInstall, "tasks", {
    extId: "tasks",
    active: false,
    space: tasksSpace,
    cleanupComplete: true,
    enabledBy: ADMIN,
    enabledAt: nowIso,
    updatedAt: nowIso,
    disabledAt: nowIso,
  });
  await afterOperation(wsActor, {}, { kind: "reconcileWorkspace" }, { state: "completed" }, deps);
  assert.equal(isRegisteredSpace(tasksSpace), false);
});

test("sweepDueRegistrations stops after 1 suspended request for an authority, bulk-backs off all due rows in one transaction, and recovers after backoff", async () => {
  const { deps, clock, notifyCalls } = authority();
  const spaces = Array.from({ length: 12 }, (_, idx) => channelUri(GROUP, `susp-ch-${idx}`)).sort();
  for (const sp of spaces) {
    assert.equal(await registerSpace(session, WORKSPACE, sp, deps), true);
  }
  notifyCalls.length = 0;
  resetAuthoritySuspensionForTests();

  clock.now += TEN_MIN - RENEW_WITHIN_MS + 1_000;
  let suspended = true;
  const origRegister = deps.register;
  deps.register = async (sess, sp, notify) => {
    if (suspended) {
      notifyCalls.push({ space: sp, notify });
      throw new XrpcError(401, "Account is takendown", "AccountTakedown");
    }
    return origRegister(sess, sp, notify);
  };

  const firstReport = await sweepDueRegistrations(deps);
  assert.deepEqual(firstReport, { registered: 0, failed: 12, skipped: [] });
  assert.equal(notifyCalls.length, 1, `expected strictly 1 PDS call across 12 due spaces, saw ${notifyCalls.length}`);

  const failureRows = getRawDb()
    .prepare("SELECT space_uri, failures, next_attempt_at FROM notification_registration_failure ORDER BY space_uri")
    .all() as Array<{ space_uri: string; failures: number; next_attempt_at: number }>;
  assert.equal(failureRows.length, 12, "all 12 due rows of the authority are bulk-backed-off");
  for (const row of failureRows) {
    assert.equal(row.failures, 1);
    assert.equal(row.next_attempt_at, clock.now + FIRST_RETRY_MS);
  }

  clock.now += 5_000;
  assert.deepEqual(await sweepDueRegistrations(deps), { registered: 0, failed: 0, skipped: [] });
  assert.equal(notifyCalls.length, 1);

  clock.now += AUTHORITY_SUSPENDED_BACKOFF_MS;
  assert.deepEqual(await sweepDueRegistrations(deps), { registered: 0, failed: 12, skipped: [] });
  assert.equal(notifyCalls.length, 2, "still-suspended release makes only 1 probe call");

  suspended = false;
  clock.now += 30_000;
  const recoveredReport = await sweepDueRegistrations(deps);
  assert.deepEqual(recoveredReport, { registered: 12, failed: 0, skipped: [] });
  assert.deepEqual(registrationProblems(WORKSPACE, clock.now), []);
});

test("two operator processes racing initial registerSpace enforce single-owner DB claim lease and reuse the exact same winning token on retry", async () => {
  const raceSpace = channelUri(GROUP, "cross-process-race");
  const registrationsPath = fileURLToPath(new URL("./registrations.ts", import.meta.url));
  const helperPath = fileURLToPath(new URL("./testing/fake-group-session.ts", import.meta.url));

  let releaseParent!: () => void;
  const parentGate = new Promise<void>((resolve) => {
    releaseParent = resolve;
  });
  let markParentClaimed!: () => void;
  const parentClaimed = new Promise<void>((resolve) => {
    markParentClaimed = resolve;
  });

  const parentSeenTokens: string[] = [];
  const parentDeps = authority().deps;
  parentDeps.now = () => Date.now();
  parentDeps.register = async (_sess, _sp, notify) => {
    parentSeenTokens.push(notify.token);
    markParentClaimed();
    await parentGate;
    throw new XrpcError(503, "transient parent failure", "ServiceUnavailable");
  };

  const parentPromise = registerSpace(session, WORKSPACE, raceSpace, parentDeps);
  await parentClaimed;

  const runChildRegister = () =>
    new Promise<{ ok: boolean; observed: string }>((resolve, reject) => {
      const script = `
        import { registerSpace } from ${JSON.stringify(registrationsPath)};
        import { fakeGroupHost, plcDid } from ${JSON.stringify(helperPath)};
        import { closeDb } from ${JSON.stringify(fileURLToPath(new URL("../lib/db.ts", import.meta.url)))};
        const { session } = await fakeGroupHost(${JSON.stringify(GROUP)}, { creatorDid: plcDid("adminreg") });
        let observed = "";
        const ok = await registerSpace(session, ${JSON.stringify(WORKSPACE)}, ${JSON.stringify(raceSpace)}, {
          now: () => Date.now(),
          register: async (_s, _sp, notify) => {
            observed = notify.token;
            return { expiresAt: Date.now() + 600_000, ttlMs: 600_000 };
          },
        });
        closeDb();
        process.stdout.write(JSON.stringify({ ok, observed }));
      `;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
        cwd: process.cwd(),
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(JSON.parse(stdout.trim()) as { ok: boolean; observed: string });
        else reject(new Error(`Child registerSpace exited ${code}: ${stderr}`));
      });
    });

  // While parent holds the active DB claim lease, child skips without calling authorizeSpaceSync!
  const duringLease = await runChildRegister();
  assert.deepEqual(duringLease, { ok: false, observed: "" });

  // Once parent fails and releases its lease (retaining the staged placeholder token), child claims and confirms the exact same token!
  releaseParent();
  assert.equal(await parentPromise, false);
  const afterRelease = await runChildRegister();
  assert.equal(afterRelease.ok, true);
  assert.equal(afterRelease.observed, parentSeenTokens[0], "retry across processes observes and confirms the exact same winning token");

  const stored = registrationRow(raceSpace);
  assert.ok(stored && stored.token.length >= 43);
  assert.equal(stored.token, parentSeenTokens[0]);
});

test("in-flight renewal awaiting a deferred grant or PDS authorizeSpaceSync while unregisterSpace archives does NOT recreate the purged row or failure state", async () => {
  for (const grantOutcome of ["resolve", "reject"] as const) {
    const { deps } = authority();
    const targetSpace = channelUri(GROUP, `archive-race-grant-${grantOutcome}`);
    assert.equal(await registerSpace(session, WORKSPACE, targetSpace, deps), true);
    assert.ok(registrationRow(targetSpace));

    let finishGrant!: () => void;
    const grantGate = new Promise<void>((resolve) => {
      finishGrant = resolve;
    });
    let grantEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      grantEntered = resolve;
    });

    deps.grant = async () => {
      grantEntered();
      await grantGate;
      if (grantOutcome === "reject") {
        throw new XrpcError(503, "Service unavailable", "ServiceUnavailable");
      }
      return session;
    };

    getRawDb().prepare("UPDATE notification_registration SET renew_at = 0 WHERE space_uri = ?").run(targetSpace);
    const renewing = renewSpaceRegistration(targetSpace, deps);
    await entered;

    await unregisterSpace(session, targetSpace);
    assert.equal(registrationRow(targetSpace), undefined);

    finishGrant();
    assert.equal(await renewing, false, `cancelled renewal (${grantOutcome}) returns false`);
    assert.equal(registrationRow(targetSpace), undefined, `purged registration row NOT recreated (${grantOutcome})`);
    assert.equal(
      getRawDb().prepare("SELECT 1 FROM notification_registration_failure WHERE space_uri = ?").get(targetSpace),
      undefined,
      `purged failure row NOT recreated (${grantOutcome})`,
    );
  }

  for (const pdsOutcome of ["resolve", "reject"] as const) {
    const { deps } = authority();
    const targetSpace = channelUri(GROUP, `archive-race-pds-${pdsOutcome}`);
    assert.equal(await registerSpace(session, WORKSPACE, targetSpace, deps), true);
    const beforeHead = readNotices([]).head;

    let finishPds!: () => void;
    const pdsGate = new Promise<void>((resolve) => {
      finishPds = resolve;
    });
    let pdsEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      pdsEntered = resolve;
    });

    const baseRegister = deps.register;
    deps.register = async (sess, sp, notify) => {
      pdsEntered();
      await pdsGate;
      if (pdsOutcome === "reject") {
        throw new XrpcError(503, "PDS error", "ServiceUnavailable");
      }
      const res = await baseRegister(sess, sp, notify);
      return typeof res === "number" ? { expiresAt: res, spaceRev: "3kzzzzzzzzzz7" } : { ...res, spaceRev: "3kzzzzzzzzzz7" };
    };

    getRawDb().prepare("UPDATE notification_registration SET renew_at = 0 WHERE space_uri = ?").run(targetSpace);
    const renewing = renewSpaceRegistration(targetSpace, deps);
    await entered;

    purgeSpaceNotifications(targetSpace);
    assert.equal(registrationRow(targetSpace), undefined);

    finishPds();
    assert.equal(await renewing, false, `post-await CAS detects archive cancellation (${pdsOutcome})`);
    assert.equal(registrationRow(targetSpace), undefined, `purged row NOT recreated (${pdsOutcome})`);
    assert.equal(
      getRawDb().prepare("SELECT 1 FROM notification_registration_failure WHERE space_uri = ?").get(targetSpace),
      undefined,
      `failure row NOT written for archived space (${pdsOutcome})`,
    );
    assert.equal(readNotices([]).head, beforeHead, "cancelled renewal emits zero wake notices");
  }
});

test("refreshWorkspaceRegistrations clears authority suspension, bypasses failure backoff timers across all active spaces, and drops removed spaces", async () => {
  const { deps, clock } = authority();
  const general = channelUri(GROUP, "general");
  const archived = channelUri(GROUP, "archived-old");
  const activeSpaces = [META, MEMBERS, WORKSPACE, INBOX, general];
  deps.activeSpaces = async () => activeSpaces;

  // Seed backed-off failure rows (next_attempt_at far in the future) + a stale registration on `archived`
  assert.equal(await registerSpace(session, WORKSPACE, archived, deps), true);
  let failAll = true;
  const baseRegister = deps.register;
  deps.register = async (sess, sp, notify) => {
    if (failAll) {
      throw new XrpcError(401, "Authority deactivated", "AccountDeactivated");
    }
    return baseRegister(sess, sp, notify);
  };
  for (const sp of activeSpaces) {
    assert.equal(await registerSpace(session, WORKSPACE, sp, deps), false);
  }
  // Normal `isDue` / `sweepRegistrations` is still within `FIRST_RETRY_MS` / `AUTHORITY_SUSPENDED_BACKOFF_MS` backoff!
  assert.equal(registrationProblems(WORKSPACE, clock.now).length, activeSpaces.length);

  // `refreshWorkspaceRegistrations` clears cached suspension and unconditionally refreshes every active space immediately!
  failAll = false;
  const refreshed = await refreshWorkspaceRegistrations(session, WORKSPACE, deps);
  assert.deepEqual(refreshed, { registered: activeSpaces.length, failed: 0 });
  assert.deepEqual(registrationProblems(WORKSPACE, clock.now), []);
  for (const sp of activeSpaces) {
    assert.equal(isRegisteredSpace(sp), true, `${sp} must be registered immediately`);
  }
  assert.equal(isRegisteredSpace(archived), false, "removed/archived space registration dropped");
});

test("Wave 3B: missed parking window under held RENEW_SWEEP_LEASE, dormant failure/overdue reporting, discovery sweep non-wake, and clock-rollback normalization", async () => {
  const { deps, clock, notifyCalls } = authority();
  await registerSpace(session, WORKSPACE, GENERAL, deps);
  notifyCalls.length = 0;

  // 1. Missed parking window via held RENEW_SWEEP_LEASE -> skipped tick -> expires -> renewed next cycle -> parked cleanly on following due cycle
  clock.now += IDLE_REGISTRATION_WINDOW_MS;
  getRawDb()
    .prepare("INSERT OR REPLACE INTO oauth_request_lock (name, token, expires_at) VALUES ('notice-registration-renew', 'other-worker', ?)")
    .run(Math.floor(clock.now / 1000) + 120);
  assert.equal(await sweepDueRegistrations(deps), null, "sweep skipped while another worker holds RENEW_SWEEP_LEASE");
  assert.equal(registrationRow(GENERAL)!.dormant_at, null);

  // Release lock after expiry -> row is now expired (expires_at <= now), so it is NOT park-eligible and renews first (and immediately re-parks since still idle >= 30m)!
  getRawDb().prepare("DELETE FROM oauth_request_lock WHERE name = 'notice-registration-renew'").run();
  assert.equal(
    isParkEligible(
      {
        token: registrationRow(GENERAL)!.token,
        hasFailure: false,
        dormant_at: null,
        expires_at: registrationRow(GENERAL)!.expires_at,
        last_activity_at: registrationRow(GENERAL)!.last_activity_at,
      },
      clock.now,
    ),
    false,
    "expired row is not park-eligible",
  );
  const resAfterLease = await sweepDueRegistrations(deps);
  assert.equal(resAfterLease?.registered, 1);
  assert.equal(registrationRow(GENERAL)!.dormant_at, clock.now, "still-idle row parks cleanly right after catching up");

  // 2. Discovery sweep (sweepRegistrations) does NOT reset last_activity_at or kick a dormant row back to warm!
  const beforeDisc = registrationRow(GENERAL)!;
  clock.now += 31 * 60 * 1000;
  deps.activeSpaces = async () => [GENERAL];
  const discReport = await sweepRegistrations(deps);
  assert.deepEqual(discReport, { registered: 0, failed: 0, skipped: [] });
  const afterDisc = registrationRow(GENERAL)!;
  assert.equal(afterDisc.dormant_at, beforeDisc.dormant_at, "discovery sweep keeps dormant row dormant");
  assert.equal(afterDisc.last_activity_at, beforeDisc.last_activity_at, "discovery sweep does not reset last_activity_at");

  // 3. Overdue dormant row (now >= renew_at after 6h downtime) AND failed dormant row are both reported by registrationProblems!
  const parkedRenewAt = afterDisc.renew_at;
  assert.deepEqual(registrationProblems(WORKSPACE, parkedRenewAt - 1_000), [], "healthy dormant row before 6h deadline reports no problem");
  const overdueProblems = registrationProblems(WORKSPACE, parkedRenewAt);
  assert.equal(overdueProblems.length, 1);
  assert.equal(overdueProblems[0]!.space, GENERAL);
  assert.ok(overdueProblems[0]!.expiredAt);

  // Failed dormant row (even before 6h renew_at) is also reported!
  getRawDb()
    .prepare("INSERT INTO notification_registration_failure (space_uri, workspace_uri, failures, next_attempt_at, last_error) VALUES (?, ?, 1, ?, 'XRPCError 503')")
    .run(GENERAL, WORKSPACE, parkedRenewAt - 10_000);
  const failedDormantProblems = registrationProblems(WORKSPACE, parkedRenewAt - 60_000);
  assert.equal(failedDormantProblems.length, 1);
  assert.equal(failedDormantProblems[0]!.failures, 1);
  getRawDb().prepare("DELETE FROM notification_registration_failure WHERE space_uri = ?").run(GENERAL);

  // 4. Backward clock rollback on a dormant row with ZERO webhooks pulls renew_at back within now + 6h without racing an active lease!
  const rolledBackNow = clock.now - 24 * 60 * 60 * 1000;
  const leasedSpace = channelUri(GROUP, "dormant-leased");
  getRawDb()
    .prepare(
      `INSERT INTO notification_registration
         (service_ref, space_uri, expires_at, workspace_uri, token, renew_at, generation, last_activity_at, dormant_at, ttl_ms, renew_lease_owner, renew_lease_until)
       VALUES (?, ?, ?, ?, 'tok-leased', ?, 1, ?, ?, 600000, 'active-owner', ?)`,
    )
    .run(
      SERVICE_REF,
      leasedSpace,
      clock.now + TEN_MIN,
      WORKSPACE,
      clock.now + IDLE_SAFETY_RENEW_MS,
      clock.now,
      clock.now,
      rolledBackNow + 60_000,
    );
  const origNow = deps.now;
  deps.now = () => rolledBackNow;
  await sweepDueRegistrations(deps);
  deps.now = origNow;

  const normalizedGen = registrationRow(GENERAL)!;
  assert.equal(normalizedGen.renew_at, rolledBackNow + IDLE_SAFETY_RENEW_MS, "unleased dormant row pulled back within now + 6h");
  assert.equal(normalizedGen.dormant_at, rolledBackNow);
  assert.ok(normalizedGen.last_activity_at <= rolledBackNow);

  const untouchedLeased = registrationRow(leasedSpace)!;
  assert.equal(
    untouchedLeased.renew_at,
    clock.now + IDLE_SAFETY_RENEW_MS,
    "actively leased dormant row must NOT be mutated by rollback normalization",
  );
});

test("Wave 3B: two-sided monotonic archive & replacement fencing across sweepRegistrations, refreshWorkspaceRegistrations, and backward clock rollbacks", async () => {
  // 1. Discovery snapshot before archive + backward clock rollback -> monotonic archive_seq STILL blocks staging!
  {
    const { deps, clock, notifyCalls } = authority();
    const ch = channelUri(GROUP, "archive-rollback");
    deps.activeSpaces = async () => {
      // Concurrently archive `ch` AFTER discovery snapshot AND roll the clock backward!
      await unregisterSpace(session, ch);
      clock.now -= 10 * 60 * 1000;
      return [ch];
    };
    await sweepRegistrations(deps);
    assert.equal(registrationRow(ch), undefined, "monotonic archive_seq blocks stale discovery staging even across backward clock rollback");
    assert.equal(notifyCalls.length, 0);
  }

  // 2. refreshWorkspaceRegistrations snapshot before archive -> monotonic archive_seq blocks staging!
  {
    const { deps, notifyCalls } = authority();
    const ch = channelUri(GROUP, "refresh-archive-race");
    deps.activeSpaces = async () => {
      await unregisterSpace(session, ch);
      return [ch];
    };
    const res = await refreshWorkspaceRegistrations(session, WORKSPACE, deps);
    assert.deepEqual(res, { registered: 0, failed: 1 });
    assert.equal(registrationRow(ch), undefined, "monotonic archive_seq blocks stale refreshWorkspaceRegistrations staging");
    assert.equal(notifyCalls.length, 0);
  }

  // 3. Replacement registration created between snapshot and purge -> (expectedToken, expectedGeneration) protects replacement!
  for (const mode of ["sweep", "refresh"] as const) {
    getRawDb().prepare("DELETE FROM notification_registration").run();
    getRawDb().prepare("DELETE FROM notification_registration_archive").run();
    getRawDb().prepare("DELETE FROM oauth_request_lock").run();
    const { deps } = authority();
    const ch = channelUri(GROUP, `replace-race-${mode}`);
    assert.equal(await registerSpace(session, WORKSPACE, ch, deps), true);
    const oldToken = registrationRow(ch)!.token;

    deps.activeSpaces = async () => {
      // Archive & re-create with a brand-new token between snapshot and removal!
      await unregisterSpace(session, ch);
      assert.equal(await registerSpace(session, WORKSPACE, ch, deps, { markActive: true, allowUnarchive: true }), true);
      return [];
    };

    if (mode === "sweep") {
      await sweepRegistrations(deps);
    } else {
      await refreshWorkspaceRegistrations(session, WORKSPACE, deps);
    }
    const surviving = registrationRow(ch);
    assert.ok(surviving, `${mode}: replacement registration must NOT be deleted by stale snapshot purge`);
    assert.notEqual(surviving.token, oldToken);
  }
});

test("Wave 3B: symmetric replay-safe afterOperation guards pre-upgrade archives, first-fence races, disable->enable->replay, and paused isSpaceActive concurrent re-enable with claim contention", async () => {
  // 1. Pre-upgrade archive (empty archive table) + replayed createChannel -> live check blocks re-registration;
  //    AND first archive fence committed between snapshotArchiveSeq and staging -> seq > snapshotArchiveSeq blocks staging;
  //    AND still-active creation retry succeeds!
  {
    const { deps, notifyCalls } = authority();
    const chPreUpgrade = channelUri(GROUP, "pre-upgrade-archived");
    const chFirstFence = channelUri(GROUP, "first-fence-race");
    const chStillActive = channelUri(GROUP, "still-active");

    deps.isSpaceActive = async (_s, _w, sp) => {
      if (sp === chPreUpgrade) return false;
      if (sp === chFirstFence) {
        // Archive commits while isSpaceActive is in flight (first archive fence ever, seq 0 -> 1!)
        await unregisterSpace(session, chFirstFence);
        return true;
      }
      return sp === chStillActive;
    };

    await afterOperation(
      actor,
      { createsSpaces: () => [chPreUpgrade, chFirstFence, chStillActive] },
      { kind: "createChannel" },
      { state: "completed" },
      deps,
    );
    assert.equal(registrationRow(chPreUpgrade), undefined, "pre-upgrade archive blocked by live isSpaceActive check");
    assert.equal(registrationRow(chFirstFence), undefined, "first archive fence committed during isSpaceActive blocks staging");
    assert.ok(registrationRow(chStillActive), "active channel creation registers cleanly");
    assert.equal(notifyCalls.length, 1);
  }

  // 2. disableExtension -> enableExtension -> replay disableExtension preserves live registration & notices untouched (no purge, no fence)!
  {
    const { deps } = authority();
    const extSpace = tasksSpaceUri(GROUP, "self");
    assert.equal(await registerSpace(session, WORKSPACE, extSpace, deps), true);
    recordWriteNotification({ space: extSpace, repo: GROUP, repoRev: "3kabcdefghij2" });
    deps.isSpaceActive = async () => true;

    await afterOperation(
      actor,
      { archivesSpaces: () => [extSpace] },
      { kind: "disableExtension" },
      { state: "completed" },
      deps,
    );
    assert.ok(registrationRow(extSpace), "replayed disableExtension must preserve active extension registration");
    assert.equal(
      (getRawDb().prepare("SELECT COUNT(*) AS cnt FROM space_notification WHERE space_uri = ?").get(extSpace) as { cnt: number }).cnt,
      1,
    );
    assert.equal(
      getRawDb().prepare("SELECT 1 FROM notification_registration_archive WHERE space_uri = ?").get(extSpace),
      undefined,
      "skipped replay must write zero archive fence",
    );
  }

  // 3. Paused isSpaceActive concurrent re-enable for BOTH starting states:
  //    (a) heldBefore === null (expectedAbsence: true)
  {
    const { deps } = authority();
    const extSpace = tasksSpaceUri(GROUP, "paused-absent");
    let releaseArchiveCheck!: () => void;
    let enteredArchiveCheck!: () => void;
    const archiveGate = new Promise<void>((r) => { releaseArchiveCheck = r; });
    const archiveEntered = new Promise<void>((r) => { enteredArchiveCheck = r; });

    const archiveDeps: SweepDeps = {
      ...deps,
      isSpaceActive: async () => {
        enteredArchiveCheck();
        await archiveGate;
        return false; // stale snapshot saw inactive
      },
    };
    const archiveTask = afterOperation(
      actor,
      { archivesSpaces: () => [extSpace] },
      { kind: "disableExtension" },
      { state: "completed" },
      archiveDeps,
    );
    await archiveEntered;

    // Concurrent enableExtension runs & registers extSpace while archive's isSpaceActive is paused!
    const enableDeps: SweepDeps = { ...deps, isSpaceActive: async () => true };
    await afterOperation(
      actor,
      { createsSpaces: () => [extSpace] },
      { kind: "enableExtension" },
      { state: "completed" },
      enableDeps,
    );
    assert.ok(registrationRow(extSpace));

    releaseArchiveCheck();
    await archiveTask;
    assert.ok(registrationRow(extSpace), "expectedAbsence fence must abort stale archive after concurrent re-enable");
    assert.equal(
      getRawDb().prepare("SELECT 1 FROM notification_registration_archive WHERE space_uri = ?").get(extSpace),
      undefined,
      "aborted expectedAbsence purge must write no archive fence",
    );
  }

  //    (b) heldBefore !== null + LIVE renewal-claim contention + future failure backoff!
  {
    const { deps, clock, notifyCalls } = authority();
    const extSpace = tasksSpaceUri(GROUP, "paused-present-contended");
    assert.equal(await registerSpace(session, WORKSPACE, extSpace, deps), true);
    const origGen = registrationRow(extSpace)!.generation;
    const origTok = registrationRow(extSpace)!.token;

    // Put row into dormant state with a future failure backoff AND an active live renewal claim held by another worker!
    getRawDb()
      .prepare(
        `UPDATE notification_registration
         SET dormant_at = ?, renew_at = ?, renew_lease_owner = 'other-owner', renew_lease_until = ?
         WHERE space_uri = ?`,
      )
      .run(clock.now - 1_000, clock.now + IDLE_SAFETY_RENEW_MS, clock.now + RENEWAL_CLAIM_LEASE_MS, extSpace);
    getRawDb()
      .prepare("INSERT INTO notification_registration_failure (space_uri, workspace_uri, failures, next_attempt_at, last_error) VALUES (?, ?, 3, ?, 'XRPCError 503')")
      .run(extSpace, WORKSPACE, clock.now + 120_000);

    let releaseArchiveCheck!: () => void;
    let enteredArchiveCheck!: () => void;
    const archiveGate = new Promise<void>((r) => { releaseArchiveCheck = r; });
    const archiveEntered = new Promise<void>((r) => { enteredArchiveCheck = r; });

    const archiveDeps: SweepDeps = {
      ...deps,
      isSpaceActive: async () => {
        enteredArchiveCheck();
        await archiveGate;
        return false;
      },
    };
    const archiveTask = afterOperation(
      actor,
      { archivesSpaces: () => [extSpace] },
      { kind: "disableExtension" },
      { state: "completed" },
      archiveDeps,
    );
    await archiveEntered;

    // Concurrent enableExtension runs under live lease contention:
    // MUST unconditionally bump generation + 1, clear dormant_at = NULL, set renew_at = 0, AND reset failure next_attempt_at = 0!
    notifyCalls.length = 0;
    const enableDeps: SweepDeps = { ...deps, isSpaceActive: async () => true };
    await afterOperation(
      actor,
      { createsSpaces: () => [extSpace] },
      { kind: "enableExtension" },
      { state: "completed" },
      enableDeps,
    );
    assert.equal(notifyCalls.length, 0, "does not call authorizeSpaceSync while another worker holds live lease");

    const afterEnable = registrationRow(extSpace)!;
    assert.equal(afterEnable.generation, origGen + 1, "generation bumped unconditionally even under lease contention");
    assert.equal(afterEnable.token, origTok, "webhook token preserved");
    assert.equal(afterEnable.dormant_at, null, "woken warm unconditionally");
    assert.equal(afterEnable.renew_at, 0, "marked due immediately");
    const failRow = getRawDb()
      .prepare("SELECT next_attempt_at FROM notification_registration_failure WHERE space_uri = ?")
      .get(extSpace) as { next_attempt_at: number };
    assert.equal(failRow.next_attempt_at, 0, "inherited failure backoff reset to 0");

    // Delayed archive resumes with old (origTok, origGen) -> generation mismatch aborts purge cleanly!
    releaseArchiveCheck();
    await archiveTask;
    assert.ok(registrationRow(extSpace), "generation bump fenced delayed archive purge");

    // Existing owner releases its lease in finally -> FIRST sweep renews immediately!
    getRawDb()
      .prepare("UPDATE notification_registration SET renew_lease_owner = NULL, renew_lease_until = NULL WHERE space_uri = ?")
      .run(extSpace);
    const firstSweep = await sweepDueRegistrations(deps);
    assert.equal(firstSweep?.registered, 1, "renewal completes on the very first sweep after lease release");
    assert.equal(notifyCalls.length, 1);
    assert.equal(registrationRow(extSpace)!.dormant_at, null);
  }
});

test("Wave 3B: claim & heartbeat races (staging vs sweep, overlapping #registrationExpired resolve & reject, slow heartbeat, and #repoWrite merge during in-flight renewal)", async () => {
  // 1. Two-worker initial staging vs sweepDueRegistrations: exact authorizeSpaceSync call count === 1
  {
    const { deps, notifyCalls } = authority();
    const ch = channelUri(GROUP, "staging-vs-sweep");
    let releaseStage!: () => void;
    let enteredStage!: () => void;
    const stageGate = new Promise<void>((r) => { releaseStage = r; });
    const stageEntered = new Promise<void>((r) => { enteredStage = r; });
    const baseRegister = deps.register;
    deps.register = async (s, sp, notify) => {
      enteredStage();
      await stageGate;
      return baseRegister(s, sp, notify);
    };
    const stageTask = registerSpace(session, WORKSPACE, ch, deps);
    await stageEntered;
    const sweepRes = await sweepDueRegistrations(deps);
    assert.deepEqual(sweepRes, { registered: 0, failed: 0, skipped: [] });
    releaseStage();
    assert.equal(await stageTask, true);
    assert.equal(notifyCalls.length, 1, "exact authorizeSpaceSync call count === 1");
  }

  // 2. #registrationExpired blocked in deps.grant while sweep renews first:
  //    BOTH when delayed deps.grant resolves AND when delayed deps.grant rejects ->
  //    zero duplicate authorizeSpaceSync calls, zero failure rows written, healthy registration preserved!
  for (const grantResult of ["resolve", "reject"] as const) {
    getRawDb().prepare("DELETE FROM notification_registration").run();
    getRawDb().prepare("DELETE FROM notification_registration_failure").run();
    const { deps, clock, notifyCalls } = authority();
    const ch = channelUri(GROUP, `exp-vs-sweep-${grantResult}`);
    assert.equal(await registerSpace(session, WORKSPACE, ch, deps), true);
    notifyCalls.length = 0;

    let releaseExpGrant!: () => void;
    let enteredExpGrant!: () => void;
    const expGrantGate = new Promise<void>((r) => { releaseExpGrant = r; });
    const expGrantEntered = new Promise<void>((r) => { enteredExpGrant = r; });

    const expDeps: SweepDeps = {
      ...deps,
      grant: async () => {
        enteredExpGrant();
        await expGrantGate;
        if (grantResult === "reject") throw new XrpcError(503, "delayed grant failure", "ServiceUnavailable");
        return session;
      },
    };

    clock.now += 15 * 60_000;
    handleRegistrationExpiredNotice(ch, "3kabcdefghij9", expDeps);
    await expGrantEntered;

    // Concurrent fast sweep renews the space first!
    const sweepRes = await sweepDueRegistrations(deps);
    assert.equal(sweepRes?.registered, 1);
    assert.equal(notifyCalls.length, 1);

    // Delayed #registrationExpired grant now settles (resolves OR rejects)
    releaseExpGrant();
    await flushPendingRenewals();

    assert.equal(notifyCalls.length, 1, `delayed grant ${grantResult} must cause zero duplicate authorizeSpaceSync calls`);
    assert.deepEqual(registrationProblems(WORKSPACE, clock.now), [], `delayed grant ${grantResult} must write zero failure rows`);
    assert.ok(registrationRow(ch)!.expires_at > clock.now, "healthy registration preserved");
  }

  // 3. Slow deps.register exceeding RENEWAL_CLAIM_LEASE_MS: heartbeat extends renew_lease_until so concurrent worker cannot steal claim!
  {
    const { deps, clock, notifyCalls } = authority();
    deps.claimHeartbeatMs = 20;
    const ch = channelUri(GROUP, "slow-heartbeat");
    assert.equal(await registerSpace(session, WORKSPACE, ch, deps), true);
    notifyCalls.length = 0;
    getRawDb().prepare("UPDATE notification_registration SET renew_at = 0 WHERE space_uri = ?").run(ch);

    let releaseSlow!: () => void;
    let enteredSlow!: () => void;
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });
    const slowEntered = new Promise<void>((r) => { enteredSlow = r; });
    const baseRegister = deps.register;
    deps.register = async (s, sp, notify) => {
      enteredSlow();
      await slowGate;
      return baseRegister(s, sp, notify);
    };

    const slowTask = registerSpace(session, WORKSPACE, ch, deps, { renewalOnly: true });
    await slowEntered;
    const initialLease = registrationRow(ch)!.renew_lease_until!;
    assert.equal(initialLease, clock.now + RENEWAL_CLAIM_LEASE_MS);

    // Advance virtual clock PAST the original 60s lease (75s) and let the heartbeat tick extend renew_lease_until!
    clock.now += RENEWAL_CLAIM_LEASE_MS + 15_000;
    await new Promise((r) => setTimeout(r, 60));
    const extendedLease = registrationRow(ch)!.renew_lease_until!;
    assert.ok(extendedLease > initialLease && extendedLease > clock.now, "heartbeat must extend renew_lease_until past original 60s expiry");

    // Concurrent sweep at +75s sees the heartbeated lease as still live and cannot steal the claim!
    assert.deepEqual(await sweepDueRegistrations(deps), { registered: 0, failed: 0, skipped: [] });
    releaseSlow();
    assert.equal(await slowTask, true);
    assert.equal(notifyCalls.length, 1);
    assert.equal(registrationRow(ch)!.renew_lease_owner, null, "lease released after completion");
    assert.equal(registrationRow(ch)!.renew_lease_until, null);
  }

  // 4. Active #repoWrite during in-flight renewal (both warm and dormant safety-net) merges cleanly without livelock!
  for (const startDormant of [false, true] as const) {
    getRawDb().prepare("DELETE FROM notification_registration").run();
    const { deps, clock } = authority();
    const ch = channelUri(GROUP, `write-merge-${startDormant ? "dormant" : "warm"}`);
    assert.equal(await registerSpace(session, WORKSPACE, ch, deps), true);
    const tok = registrationRow(ch)!.token;

    if (startDormant) {
      // Advance 7 hours so space is dormant and due for 6h safety-net renewal
      clock.now += 7 * 60 * 60 * 1000;
      getRawDb()
        .prepare("UPDATE notification_registration SET dormant_at = ?, renew_at = ? WHERE space_uri = ?")
        .run(clock.now - IDLE_SAFETY_RENEW_MS, clock.now, ch);
    } else {
      clock.now += 8 * 60 * 1000;
    }

    let releaseRenew!: () => void;
    let enteredRenew!: () => void;
    const renewGate = new Promise<void>((r) => { releaseRenew = r; });
    const renewEntered = new Promise<void>((r) => { enteredRenew = r; });
    const baseRegister = deps.register;
    deps.register = async (s, sp, notify) => {
      enteredRenew();
      await renewGate;
      return baseRegister(s, sp, notify);
    };

    const renewTask = sweepDueRegistrations(deps);
    await renewEntered;

    // Live #repoWrite webhook arrives while renewal is in flight!
    recordOperatorWebhookWrite({
      space: ch,
      token: tok,
      repo: GROUP,
      repoRev: "3kzzzzzzzzzz5",
      spaceRev: "3kzzzzzzzzzz5",
      nowMs: clock.now,
    });

    releaseRenew();
    const report = await renewTask;
    assert.equal(report?.registered, 1, "renewal commits cleanly despite concurrent #repoWrite");
    const merged = registrationRow(ch)!;
    assert.equal(merged.expires_at, clock.now + TEN_MIN, "committed new expires_at");
    assert.equal(merged.dormant_at, null, "merged live activity keeps/wakes space warm");
    assert.equal(merged.renew_at, merged.expires_at - computeRenewWithinMs(TEN_MIN), "warm renew_at scheduled");
    assert.equal(merged.last_space_rev, "3kzzzzzzzzzz5", "preserved webhook spaceRev");
    assert.equal(merged.renew_lease_owner, null, "lease released cleanly");
    assert.equal(merged.renew_lease_until, null, "lease expiry cleared cleanly");
  }
});

void advanceSpaceRev;
void META;
void MEMBERS;
