import { randomBytes, randomUUID } from "node:crypto";
import type { OAuthSession } from "@atproto/oauth-client-node";
import { claimLease } from "../auth/oauth-request-lock";
import { appInboxState, spaceExists } from "../atproto/space-ops";
import { describeRepoFailure } from "@flock/protocol/atproto/repo-failure";
import { credentialLifetimeMs, SPACE_CREDENTIAL_LIFETIME_MS } from "@flock/protocol/atproto/space-credential-core";
import { isScopeMissingError, XrpcError } from "@flock/protocol/atproto/xrpc";
import { mapLimited } from "@flock/protocol/map-limited";
import { isSpaceDeleted, mintSpaceCredential, type SpaceNotifyTarget } from "../atproto/space-credential";
import { getConfig } from "@flock/deployment/config";
import { getRawDb } from "../lib/db";
import {
  appInboxUri,
  channelUri,
  groupMembersUri,
  groupMetaUri,
  inboxUri,
  parseAppInboxUri,
  requireSpaceAuthority,
  workspaceUri,
} from "@flock/protocol/keys";
import { parseWorkspaceRef, type OperatorActor } from "./actor";
import { AuthorityReauthorizationRequiredError, restoreAuthorityGrant } from "./authority-grant";
import {
  AUTHORITY_SUSPENDED_BACKOFF_MS,
  getAuthoritySuspensionError,
  isSuspensionError,
  markAuthorityHealthy,
  tripAuthoritySuspension,
} from "./authority-suspension";
import { WebhookAuthError } from "./errors";
import { dropMemberList, isRegisteredSpace } from "./member-access";
import { activeExtInstalls, activeInstalls, allExtInstalls, allInstalls } from "./membership";
import { adminMutationsPaused } from "./mutations-paused";
import type { OperationView } from "./journal";
import { listJournaledWorkspaces } from "./journal";
import type { OperationKind, OperatorRequest } from "./kinds/kind";
import {
  computeRenewWithinMs,
  insertWriteNotificationInTx,
  normalizeActivityTimestamp,
  notifySpaceListeners,
  purgeSpaceNotifications,
  RENEW_WITHIN_MS,
  type PurgeSpaceNotificationsOptions,
} from "./notices";
import { constantTimeStringEqual, operatorNotifyEndpoint } from "./space-notification";
import { directoryRecords } from "./workspace-state";

export { computeRenewWithinMs, RENEW_WITHIN_MS };

// The operator's activity-aware hybrid webhook registrations (`authorizeSpaceSync` with stable 1-token-per-space `notify`):
// - Staged before calling `authorizeSpaceSync` so synchronous `confirmRegistration` succeeds.
// - Kept warm via the 60s SQL-first due loop while active (`now - last_activity_at < 30 min`).
// - Parked dormant once idle (`>= 30 min` without writes), relying on Group Host / PDS `#registrationExpired` wake notices
//   with a 6-hour operator-clock safety-net renewal ceiling (~98% fewer idle `authorizeSpaceSync` calls).
// - Reconciled by a 30-minute discovery sweep with monotonic archive-seq & `(token, generation)` snapshot fencing.

/** Interval of the fast SQL-first due-registration renewal loop (`main.ts`). */
export const RENEW_LOOP_INTERVAL_MS = 60_000;
/** Lease duration (seconds) for the renewable DB mutex guarding `sweepDueRegistrations`, heartbeated while active. */
export const RENEW_LEASE_SECONDS = 90;
const RENEW_HEARTBEAT_MS = 20_000;
const RENEW_CONCURRENCY = 4;
/** Quietness window after which a due, healthy, unexpired registration parks dormant waiting on `#registrationExpired`. */
export const IDLE_REGISTRATION_WINDOW_MS = 30 * 60 * 1000;
/** Operator-clock safety-net ceiling for dormant registrations (~98% reduction in idle `authorizeSpaceSync` calls). */
export const IDLE_SAFETY_RENEW_MS = 6 * 60 * 60 * 1000;
/** DB-backed per-space registration/renewal claim lease duration (heartbeated every 20s while in flight). */
export const RENEWAL_CLAIM_LEASE_MS = 60_000;
const DORMANT_ROLLBACK_SKEW_MS = 60_000;
/** The discovery backfill sweep runs at most this often across every operator process: its lease is also its schedule. */
export const SWEEP_INTERVAL_SECONDS = 30 * 60;
const SWEEP_LEASE = "notice-registration-sweep";
const RENEW_SWEEP_LEASE = "notice-registration-renew";
/** Short failure backoff (`15s -> 30s -> 60s -> 120s`) so transient errors recover well within the 10-minute credential TTL. */
export const FIRST_RETRY_MS = 15_000;
export const LONGEST_RETRY_MS = 120_000;

export type RegistrationOutcome = {
  expiresAt: number;
  ttlMs?: number;
  spaceRev?: string;
};

export type SpaceDeletedOutcome = "deleted" | "live" | "blocked" | "unavailable";

export type RegistrationDeps = {
  /** Authorizes sync & inline webhook registration for `space` with stable `notify`; returns expiry ms or full outcome. */
  register(session: OAuthSession, space: string, notify: SpaceNotifyTarget): Promise<RegistrationOutcome | number>;
  /** Confirms whether `space` is deleted at its authority (`authorizeSpaceSync` without `notify`). */
  confirmSpaceDeleted?(session: OAuthSession, space: string): Promise<boolean>;
  /** Verifies live authority state for replay-safe `afterOperation` staging/archiving. */
  isSpaceActive?(session: OAuthSession, workspace: string, space: string): Promise<boolean>;
  idleWindowMs?: number;
  idleSafetyRenewMs?: number;
  claimHeartbeatMs?: number;
  now(): number;
};

export type SweepDeps = RegistrationDeps & {
  workspaces(): Array<{ authorityDid: string; uri: string }>;
  grant(authorityDid: string): Promise<OAuthSession>;
  /** The workspace's spaces that are not archived: the workspace, its inbox and its channels. */
  activeSpaces(session: OAuthSession, workspace: string): Promise<string[]>;
};

export const registrationDeps: SweepDeps = {
  register: registerWithGrant,
  confirmSpaceDeleted: confirmDeletedWithGrant,
  isSpaceActive: defaultIsSpaceActive,
  now: () => Date.now(),
  workspaces: () => listJournaledWorkspaces(),
  grant: (authorityDid) => restoreAuthorityGrant(authorityDid),
  activeSpaces: activeWorkspaceSpaces,
};

/** Per-space serialization queue so `#registrationExpired`, `afterOperation`, and sweeps never race on the same space. */
const spaceRegistrationLocks = new Map<string, Promise<unknown>>();
/** Tracks fire-and-forget renewals triggered by `#registrationExpired` so tests or shutdown can await them cleanly. */
const pendingAsyncRenewals = new Set<Promise<unknown>>();
/** In-process mutex for `sweepDueRegistrations`. */
let dueSweepInFlight = false;

function withSpaceRegistrationLock<T>(space: string, fn: () => Promise<T>): Promise<T> {
  const previous = spaceRegistrationLocks.get(space) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tracked = next.then(() => undefined, () => undefined).finally(() => {
    if (spaceRegistrationLocks.get(space) === tracked) spaceRegistrationLocks.delete(space);
  });
  spaceRegistrationLocks.set(space, tracked);
  return next;
}

export async function flushPendingRenewals(): Promise<void> {
  while (pendingAsyncRenewals.size > 0) {
    await Promise.allSettled([...pendingAsyncRenewals]);
  }
}

function effectiveIdleWindowMs(deps: Pick<RegistrationDeps, "idleWindowMs">): number {
  return deps.idleWindowMs ?? IDLE_REGISTRATION_WINDOW_MS;
}

function effectiveIdleSafetyRenewMs(deps: Pick<RegistrationDeps, "idleSafetyRenewMs">): number {
  return deps.idleSafetyRenewMs ?? IDLE_SAFETY_RENEW_MS;
}

function isAuthorityReauthError(error: unknown): boolean {
  return (
    error instanceof AuthorityReauthorizationRequiredError
    || (error instanceof Error && error.name === "AuthorityReauthorizationRequiredError")
  );
}

/**
 * Pure predicate: returns `true` iff a healthy, unexpired, warm registration has been quiet for at least
 * `idleWindowMs` and is eligible to park dormant instead of renewing proactively.
 */
export function isParkEligible(
  row: {
    token: string;
    hasFailure: boolean;
    dormant_at: number | null;
    expires_at: number;
    last_activity_at: number;
  },
  now: number,
  idleWindowMs: number = IDLE_REGISTRATION_WINDOW_MS,
): boolean {
  return (
    row.token !== ""
    && !row.hasFailure
    && row.dormant_at === null
    && row.expires_at > now
    && row.last_activity_at > 0
    && now - row.last_activity_at >= idleWindowMs
  );
}

/** Monotonic archive sequence counter (strictly increasing via SQLite `AUTOINCREMENT`, immune to clock rollbacks). */
function currentArchiveSeq(): number {
  const db = getRawDb();
  const seqRow = db
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'notification_registration_archive'")
    .get() as { seq: number } | undefined;
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM notification_registration_archive")
    .get() as { seq: number };
  return Math.max(seqRow?.seq ?? 0, maxRow.seq);
}

type RegistrationSnapshot = { token: string; generation: number };

function getRegistrationSnapshot(space: string): RegistrationSnapshot | null {
  const row = getRawDb()
    .prepare("SELECT token, generation FROM notification_registration WHERE service_ref = ? AND space_uri = ?")
    .get(getConfig().operatorServiceRef, space) as RegistrationSnapshot | undefined;
  return row ?? null;
}

async function resolveIsSpaceActive(
  session: OAuthSession,
  workspace: string,
  space: string,
  deps: RegistrationDeps,
): Promise<boolean> {
  if (deps.isSpaceActive) {
    return deps.isSpaceActive(session, workspace, space);
  }
  const maybeSweep = deps as Partial<SweepDeps>;
  if (maybeSweep.activeSpaces) {
    const spaces = await maybeSweep.activeSpaces(session, workspace);
    return spaces.includes(space);
  }
  return defaultIsSpaceActive(session, workspace, space);
}

async function defaultIsSpaceActive(session: OAuthSession, workspace: string, space: string): Promise<boolean> {
  const spaces = await activeWorkspaceSpaces(session, workspace);
  return spaces.includes(space);
}

/**
 * Registers or drops the spaces a completed operation created or archived, symmetrically verifying live authority
 * workspace state before staging or purging so replayed operations (including pre-upgrade archives or re-enabled
 * extensions) never resurrect archived spaces or tear down live registrations.
 */
export async function afterOperation(
  actor: OperatorActor,
  kind: Pick<OperationKind, "createsSpaces" | "archivesSpaces">,
  request: OperatorRequest,
  view: Pick<OperationView, "state">,
  deps: RegistrationDeps = registrationDeps,
): Promise<void> {
  if (view.state !== "completed") return;
  for (const space of kind.createsSpaces?.(actor, request) ?? []) {
    if (parseAppInboxUri(space) && (await appInboxState(actor.session, space)) !== "present") continue;
    const snapshotArchiveSeq = currentArchiveSeq();
    let active = false;
    try {
      active = await resolveIsSpaceActive(actor.session, actor.workspace.uri, space, deps);
    } catch {
      continue;
    }
    if (!active) continue;
    await registerSpace(actor.session, actor.workspace.uri, space, deps, {
      markActive: true,
      allowUnarchive: true,
      discoveredArchiveSeq: snapshotArchiveSeq,
    });
  }
  for (const space of kind.archivesSpaces?.(actor, request) ?? []) {
    const heldBefore = getRegistrationSnapshot(space);
    let active = true;
    try {
      active = await resolveIsSpaceActive(actor.session, actor.workspace.uri, space, deps);
    } catch {
      continue;
    }
    if (active) continue;
    if (heldBefore !== null) {
      await unregisterSpace(actor.session, space, {
        expectedToken: heldBefore.token,
        expectedGeneration: heldBefore.generation,
      });
    } else {
      await unregisterSpace(actor.session, space, { expectedAbsence: true });
    }
  }
  if (request.kind === "reconcileWorkspace") {
    await syncReconciledInboxRegistrations(actor, deps);
    await syncReconciledExtensionRegistrations(actor, deps);
  }
}

export type RegisterSpaceOptions = {
  expectedGeneration?: number;
  expectedToken?: string;
  renewalOnly?: boolean;
  markActive?: boolean;
  forceRenew?: boolean;
  discoveredArchiveSeq?: number;
  allowUnarchive?: boolean;
};

type DueRegistrationRow = {
  space_uri: string;
  workspace_uri: string | null;
  token: string;
  generation: number;
};

type DueSweepRow = DueRegistrationRow & {
  expires_at: number;
  renew_at: number;
  last_activity_at: number;
  dormant_at: number | null;
  has_failure: number;
};

function recordFailureIfClaimed(
  serviceRef: string,
  space: string,
  expectedToken: string,
  expectedGeneration: number,
  claimOwner: string,
  effectiveWorkspace: string | null,
  nowMs: number,
  error: unknown,
): boolean {
  const db = getRawDb();
  let written = false;
  db.transaction(() => {
    const extant = db
      .prepare(
        `SELECT workspace_uri FROM notification_registration
         WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
      )
      .get(serviceRef, space, expectedToken, expectedGeneration, claimOwner) as { workspace_uri: string | null } | undefined;
    if (!extant) return;
    db.prepare(
      `UPDATE notification_registration
       SET renew_lease_owner = NULL, renew_lease_until = NULL
       WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
    ).run(serviceRef, space, expectedToken, expectedGeneration, claimOwner);
    const prior = db
      .prepare("SELECT failures, workspace_uri FROM notification_registration_failure WHERE space_uri = ?")
      .get(space) as { failures: number; workspace_uri: string } | undefined;
    const failures = (prior?.failures ?? 0) + 1;
    const retryIn = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS);
    const failureWorkspace = effectiveWorkspace ?? extant.workspace_uri ?? prior?.workspace_uri ?? space;
    db.prepare(
      `INSERT INTO notification_registration_failure (space_uri, workspace_uri, failures, next_attempt_at, last_error)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_uri) DO UPDATE SET
         workspace_uri = excluded.workspace_uri,
         failures = excluded.failures,
         next_attempt_at = excluded.next_attempt_at,
         last_error = excluded.last_error`,
    ).run(space, failureWorkspace, failures, nowMs + retryIn, describeRepoFailure(error));
    written = true;
  }).immediate();
  return written;
}

function bulkBackoffAuthorityRows(
  rows: readonly DueRegistrationRow[],
  nowMs: number,
  error: unknown,
): number {
  if (rows.length === 0) return 0;
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  const errorText = describeRepoFailure(error);
  let backedOff = 0;
  db.transaction(() => {
    const checkStmt = db.prepare(
      `SELECT token, workspace_uri, renew_at, renew_lease_until
       FROM notification_registration
       WHERE service_ref = ? AND space_uri = ? AND generation = ?`,
    );
    const priorStmt = db.prepare(
      "SELECT failures, workspace_uri FROM notification_registration_failure WHERE space_uri = ?",
    );
    const upsertStmt = db.prepare(
      `INSERT INTO notification_registration_failure (space_uri, workspace_uri, failures, next_attempt_at, last_error)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(space_uri) DO UPDATE SET
         workspace_uri = excluded.workspace_uri,
         failures = excluded.failures,
         next_attempt_at = excluded.next_attempt_at,
         last_error = excluded.last_error`,
    );

    for (const row of rows) {
      const extant = checkStmt.get(serviceRef, row.space_uri, row.generation) as
        | { token: string; workspace_uri: string | null; renew_at: number; renew_lease_until: number | null }
        | undefined;
      if (!extant) continue;
      if (row.token !== "" && extant.token !== row.token) continue;
      // Skip if a concurrent worker already renewed this row or currently holds a live claim lease on it.
      if (extant.token !== "" && extant.renew_at > nowMs) continue;
      if (extant.renew_lease_until !== null && extant.renew_lease_until > nowMs) continue;
      const prior = priorStmt.get(row.space_uri) as { failures: number; workspace_uri: string } | undefined;
      const failures = (prior?.failures ?? 0) + 1;
      const retryIn = Math.max(
        AUTHORITY_SUSPENDED_BACKOFF_MS,
        Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS),
      );
      const failureWorkspace = row.workspace_uri ?? extant.workspace_uri ?? prior?.workspace_uri ?? row.space_uri;
      upsertStmt.run(row.space_uri, failureWorkspace, failures, nowMs + retryIn, errorText);
      backedOff += 1;
    }
  }).immediate();
  return backedOff;
}

function parkIdleRegistration(params: {
  serviceRef: string;
  spaceUri: string;
  token: string;
  generation: number;
  selectedRenewAt: number;
  nowMs: number;
  idleWindowMs: number;
  idleSafetyRenewMs: number;
}): boolean {
  const res = getRawDb()
    .prepare(
      `UPDATE notification_registration
       SET dormant_at = ?, renew_at = ?
       WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ?
         AND dormant_at IS NULL
         AND renew_at = ?
         AND expires_at > ?
         AND last_activity_at > 0 AND last_activity_at <= ?
         AND (renew_lease_until IS NULL OR renew_lease_until <= ?)
         AND NOT EXISTS (SELECT 1 FROM notification_registration_failure WHERE space_uri = ?)`,
    )
    .run(
      params.nowMs,
      params.nowMs + params.idleSafetyRenewMs,
      params.serviceRef,
      params.spaceUri,
      params.token,
      params.generation,
      params.selectedRenewAt,
      params.nowMs,
      params.nowMs - params.idleWindowMs,
      params.nowMs,
      params.spaceUri,
    );
  return res.changes === 1;
}

/**
 * Registers or renews one space of `workspace` using a stable 1-token-per-space webhook secret.
 * Acquires a heartbeated DB-backed claim (`renew_lease_owner`/`renew_lease_until`) on BOTH initial staging and
 * existing-row renewals, enforces monotonic archive fencing (`notification_registration_archive.seq`), and fences
 * post-await commits strictly on `(service_ref, space_uri, token, generation, renew_lease_owner)` so concurrent
 * `#repoWrite` webhooks merge cleanly without livelocking renewals.
 */
export async function registerSpace(
  session: OAuthSession,
  workspace: string | null,
  space: string,
  deps: RegistrationDeps = registrationDeps,
  options: RegisterSpaceOptions = {},
): Promise<boolean> {
  return withSpaceRegistrationLock(space, async () => {
    const db = getRawDb();
    const { operatorServiceRef, operatorUrl } = getConfig();
    const authorityDid = requireSpaceAuthority(space);
    const idleWindowMs = effectiveIdleWindowMs(deps);
    const idleSafetyRenewMs = effectiveIdleSafetyRenewMs(deps);
    const isRenewalMode = options.renewalOnly === true || options.expectedGeneration !== undefined;
    const claimOwner = randomUUID();
    const claimNow = deps.now();
    const leaseUntil = claimNow + RENEWAL_CLAIM_LEASE_MS;

    type ClaimedRegistration = {
      token: string;
      generation: number;
      newlyStaged: boolean;
      effectiveWorkspace: string | null;
    };

    const claimed: ClaimedRegistration | null = isRenewalMode
      ? db.transaction((): ClaimedRegistration | null => {
        const current = db
          .prepare(
            `SELECT r.token, r.expires_at, r.renew_at, r.generation, r.workspace_uri, r.renew_lease_until,
                    COALESCE(f.next_attempt_at, 0) AS failure_next_attempt_at
             FROM notification_registration r
             LEFT JOIN notification_registration_failure f ON f.space_uri = r.space_uri
             WHERE r.service_ref = ? AND r.space_uri = ?`,
          )
          .get(operatorServiceRef, space) as
          | {
              token: string;
              expires_at: number;
              renew_at: number;
              generation: number;
              workspace_uri: string | null;
              renew_lease_until: number | null;
              failure_next_attempt_at: number;
            }
          | undefined;
        if (!current) return null;
        if (options.expectedGeneration !== undefined && current.generation !== options.expectedGeneration) {
          return null;
        }
        if (options.expectedToken !== undefined && options.expectedToken !== "" && current.token !== options.expectedToken) {
          return null;
        }
        if (options.forceRenew !== true) {
          const isRowDue = current.token === "" || current.expires_at === 0 || current.renew_at <= claimNow;
          if (!isRowDue) return null;
          if (current.failure_next_attempt_at > claimNow) return null;
        }
        if (current.token === "") {
          const candidateToken = randomBytes(32).toString("base64url");
          const upd = db
            .prepare(
              `UPDATE notification_registration
               SET token = ?, workspace_uri = COALESCE(?, workspace_uri),
                   renew_lease_owner = ?, renew_lease_until = ?
               WHERE service_ref = ? AND space_uri = ? AND token = '' AND generation = ?
                 AND (renew_lease_until IS NULL OR renew_lease_until <= ?)`,
            )
            .run(candidateToken, workspace, claimOwner, leaseUntil, operatorServiceRef, space, current.generation, claimNow);
          if (upd.changes !== 1) return null;
          return {
            token: candidateToken,
            generation: current.generation,
            newlyStaged: false,
            effectiveWorkspace: workspace ?? current.workspace_uri ?? null,
          };
        }
        const upd = db
          .prepare(
            `UPDATE notification_registration
             SET workspace_uri = COALESCE(workspace_uri, ?),
                 renew_lease_owner = ?, renew_lease_until = ?
             WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ?
               AND (renew_lease_until IS NULL OR renew_lease_until <= ?)`,
          )
          .run(workspace, claimOwner, leaseUntil, operatorServiceRef, space, current.token, current.generation, claimNow);
        if (upd.changes !== 1) return null;
        return {
          token: current.token,
          generation: current.generation,
          newlyStaged: false,
          effectiveWorkspace: workspace ?? current.workspace_uri ?? null,
        };
      }).immediate()
      : db.transaction((): ClaimedRegistration | null => {
        if (options.discoveredArchiveSeq !== undefined) {
          const archived = db
            .prepare("SELECT seq FROM notification_registration_archive WHERE space_uri = ?")
            .get(space) as { seq: number } | undefined;
          if (archived && archived.seq > options.discoveredArchiveSeq) {
            return null;
          }
        }
        if (options.allowUnarchive === true) {
          if (options.discoveredArchiveSeq !== undefined) {
            db.prepare("DELETE FROM notification_registration_archive WHERE space_uri = ? AND seq <= ?").run(
              space,
              options.discoveredArchiveSeq,
            );
          } else {
            db.prepare("DELETE FROM notification_registration_archive WHERE space_uri = ?").run(space);
          }
          db.prepare("UPDATE notification_registration_failure SET next_attempt_at = 0 WHERE space_uri = ?").run(space);
        }

        const prior = db
          .prepare(
            "SELECT token, generation, last_activity_at, workspace_uri FROM notification_registration WHERE service_ref = ? AND space_uri = ?",
          )
          .get(operatorServiceRef, space) as
          | { token: string; generation: number; last_activity_at: number; workspace_uri: string | null }
          | undefined;

        const candidateToken = randomBytes(32).toString("base64url");
        if (!prior) {
          const ins = db
            .prepare(
              `INSERT INTO notification_registration
                (service_ref, space_uri, expires_at, workspace_uri, token, renew_at, last_space_rev, generation,
                 last_activity_at, dormant_at, ttl_ms, renew_lease_owner, renew_lease_until)
               VALUES (?, ?, 0, ?, ?, 0, NULL, 1, ?, NULL, 600000, ?, ?)
               ON CONFLICT(service_ref, space_uri) DO NOTHING`,
            )
            .run(operatorServiceRef, space, workspace, candidateToken, claimNow, claimOwner, leaseUntil);
          if (ins.changes === 1) {
            return {
              token: candidateToken,
              generation: 1,
              newlyStaged: true,
              effectiveWorkspace: workspace,
            };
          }
        }

        const existing = db
          .prepare(
            "SELECT token, generation, last_activity_at, workspace_uri FROM notification_registration WHERE service_ref = ? AND space_uri = ?",
          )
          .get(operatorServiceRef, space) as
          | { token: string; generation: number; last_activity_at: number; workspace_uri: string | null }
          | undefined;
        if (!existing) return null;

        if (options.allowUnarchive === true) {
          // Unconditionally fence older-generation workers & delayed archive purges and mark warm+due immediately,
          // even if another worker currently holds an active renewal claim lease.
          const nextActivity = normalizeActivityTimestamp(existing.last_activity_at, claimNow);
          db.prepare(
            `UPDATE notification_registration
             SET generation = generation + 1,
                 dormant_at = NULL,
                 last_activity_at = ?,
                 renew_at = 0,
                 workspace_uri = COALESCE(?, workspace_uri)
             WHERE service_ref = ? AND space_uri = ?`,
          ).run(nextActivity, workspace, operatorServiceRef, space);
        }

        const claimRes = db
          .prepare(
            `UPDATE notification_registration
             SET token = CASE WHEN token = '' THEN ? ELSE token END,
                 workspace_uri = COALESCE(workspace_uri, ?),
                 renew_lease_owner = ?,
                 renew_lease_until = ?
             WHERE service_ref = ? AND space_uri = ?
               AND (renew_lease_until IS NULL OR renew_lease_until <= ?)`,
          )
          .run(candidateToken, workspace, claimOwner, leaseUntil, operatorServiceRef, space, claimNow);
        if (claimRes.changes !== 1) return null;

        const row = db
          .prepare(
            "SELECT token, generation, workspace_uri FROM notification_registration WHERE service_ref = ? AND space_uri = ? AND renew_lease_owner = ?",
          )
          .get(operatorServiceRef, space, claimOwner) as
          | { token: string; generation: number; workspace_uri: string | null }
          | undefined;
        if (!row) return null;
        return {
          token: row.token,
          generation: row.generation,
          newlyStaged: false,
          effectiveWorkspace: workspace ?? row.workspace_uri ?? null,
        };
      }).immediate();

    if (!claimed) return false;

    const refreshClaimLease = () => {
      try {
        db.prepare(
          `UPDATE notification_registration
           SET renew_lease_until = ?
           WHERE service_ref = ? AND space_uri = ? AND renew_lease_owner = ?`,
        ).run(deps.now() + RENEWAL_CLAIM_LEASE_MS, operatorServiceRef, space, claimOwner);
      } catch {
        // Best-effort heartbeat; DB may be closing in test teardown.
      }
    };
    const leaseHeartbeat = setInterval(refreshClaimLease, deps.claimHeartbeatMs ?? RENEW_HEARTBEAT_MS);
    leaseHeartbeat.unref?.();

    try {
      const notify: SpaceNotifyTarget = { endpoint: operatorNotifyEndpoint(operatorUrl), token: claimed.token };
      let rawOutcome: RegistrationOutcome | number;
      try {
        rawOutcome = await deps.register(session, space, notify);
      } catch (error) {
        if (isSuspensionError(error)) {
          tripAuthoritySuspension(authorityDid, error, deps.now());
        }
        if (isSpaceDeleted(error) || (error instanceof XrpcError && error.code === "SpaceDeleted")) {
          let shouldDropMembers = false;
          db.transaction(() => {
            const extant = db
              .prepare(
                `SELECT 1 FROM notification_registration
                 WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
              )
              .get(operatorServiceRef, space, claimed.token, claimed.generation, claimOwner);
            if (!extant) return;
            if (claimed.newlyStaged) {
              db.prepare(
                `DELETE FROM notification_registration
                 WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
              ).run(operatorServiceRef, space, claimed.token, claimed.generation, claimOwner);
              db.prepare("DELETE FROM notification_registration_failure WHERE space_uri = ?").run(space);
            } else {
              db.prepare("DELETE FROM space_notification WHERE space_uri = ?").run(space);
              db.prepare("DELETE FROM space_notification_space_floor WHERE space_uri = ?").run(space);
              db.prepare("DELETE FROM notification_registration WHERE space_uri = ?").run(space);
              db.prepare("DELETE FROM notification_registration_failure WHERE space_uri = ?").run(space);
              shouldDropMembers = true;
            }
          }).immediate();
          if (shouldDropMembers) dropMemberList(space);
          return false;
        }
        recordFailureIfClaimed(
          operatorServiceRef,
          space,
          claimed.token,
          claimed.generation,
          claimOwner,
          claimed.effectiveWorkspace,
          deps.now(),
          error,
        );
        return false;
      }

      const now = deps.now();
      markAuthorityHealthy(authorityDid, now);
      const outcome: RegistrationOutcome = typeof rawOutcome === "number" ? { expiresAt: rawOutcome } : rawOutcome;
      const ttlMs = outcome.ttlMs ?? Math.max(0, outcome.expiresAt - now);
      const warmRenewAt = outcome.expiresAt - computeRenewWithinMs(ttlMs);

      let committed = false;
      let wakeEmitted = false;
      db.transaction(() => {
        const current = db
          .prepare(
            `SELECT last_activity_at, last_space_rev, workspace_uri
             FROM notification_registration
             WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
          )
          .get(operatorServiceRef, space, claimed.token, claimed.generation, claimOwner) as
          | { last_activity_at: number; last_space_rev: string | null; workspace_uri: string | null }
          | undefined;
        if (!current) return;

        const currentRev = current.last_space_rev ?? null;
        let nextRev = currentRev;
        const shouldWake = outcome.spaceRev !== undefined && (currentRev === null || outcome.spaceRev > currentRev);
        if (shouldWake && outcome.spaceRev !== undefined) {
          nextRev = outcome.spaceRev;
        }

        const effectiveActivity =
          current.last_activity_at > now + DORMANT_ROLLBACK_SKEW_MS ? now : current.last_activity_at;
        let nextLastActivityAt: number;
        let nextDormantAt: number | null;
        let nextRenewAt: number;
        if (claimed.newlyStaged || options.markActive === true) {
          nextLastActivityAt = normalizeActivityTimestamp(current.last_activity_at, now);
          nextDormantAt = null;
          nextRenewAt = warmRenewAt;
        } else if (effectiveActivity > 0 && now - effectiveActivity >= idleWindowMs) {
          nextLastActivityAt = effectiveActivity;
          nextDormantAt = now;
          nextRenewAt = now + idleSafetyRenewMs;
        } else {
          nextLastActivityAt = effectiveActivity > 0 ? effectiveActivity : now;
          nextDormantAt = null;
          nextRenewAt = warmRenewAt;
        }

        const storedWorkspace = claimed.effectiveWorkspace ?? current.workspace_uri ?? null;
        const res = db
          .prepare(
            `UPDATE notification_registration
             SET expires_at = ?,
                 workspace_uri = ?,
                 renew_at = ?,
                 last_space_rev = ?,
                 last_activity_at = ?,
                 dormant_at = ?,
                 ttl_ms = ?,
                 renew_lease_owner = NULL,
                 renew_lease_until = NULL
             WHERE service_ref = ? AND space_uri = ? AND token = ? AND generation = ? AND renew_lease_owner = ?`,
          )
          .run(
            outcome.expiresAt,
            storedWorkspace,
            nextRenewAt,
            nextRev,
            nextLastActivityAt,
            nextDormantAt,
            ttlMs,
            operatorServiceRef,
            space,
            claimed.token,
            claimed.generation,
            claimOwner,
          );
        if (res.changes !== 1) return;
        db.prepare("DELETE FROM notification_registration_failure WHERE space_uri = ?").run(space);
        if (shouldWake && outcome.spaceRev !== undefined) {
          insertWriteNotificationInTx(db, { space, repo: "", repoRev: outcome.spaceRev }, Math.floor(now / 1000));
          wakeEmitted = true;
        }
        committed = true;
      }).immediate();

      if (!committed) return false;
      if (wakeEmitted) notifySpaceListeners();
      return true;
    } finally {
      clearInterval(leaseHeartbeat);
      try {
        db.prepare(
          `UPDATE notification_registration
           SET renew_lease_owner = NULL, renew_lease_until = NULL
           WHERE service_ref = ? AND space_uri = ? AND renew_lease_owner = ?`,
        ).run(operatorServiceRef, space, claimOwner);
      } catch {
        // Ignore if DB was closed by test teardown.
      }
    }
  });
}

/**
 * Drops an archived space's local registration, failure state, cached member list, and notices, and records a
 * monotonic archive fence (`notification_registration_archive.seq`) inside the same transaction.
 */
export async function unregisterSpace(
  _session: OAuthSession,
  space: string,
  opts?: Omit<PurgeSpaceNotificationsOptions, "recordArchive">,
): Promise<boolean> {
  return withSpaceRegistrationLock(space, async () => {
    const purged = purgeSpaceNotifications(space, { ...opts, recordArchive: true });
    if (purged) dropMemberList(space);
    return purged;
  });
}

/** Renews a single space registration by restoring its workspace authority's grant (used by `#registrationExpired`). */
export async function renewSpaceRegistration(space: string, deps: SweepDeps = registrationDeps): Promise<boolean> {
  if (adminMutationsPaused()) return false;
  const db = getRawDb();
  const row = db
    .prepare("SELECT workspace_uri, token, generation FROM notification_registration WHERE service_ref = ? AND space_uri = ?")
    .get(getConfig().operatorServiceRef, space) as { workspace_uri: string | null; token: string; generation: number } | undefined;
  if (!row) return false;

  const authorityDid = requireSpaceAuthority(space);
  const dueRow: DueRegistrationRow = {
    space_uri: space,
    workspace_uri: row.workspace_uri,
    token: row.token,
    generation: row.generation,
  };
  const preSuspended = getAuthoritySuspensionError(authorityDid, deps.now());
  if (preSuspended) {
    bulkBackoffAuthorityRows([dueRow], deps.now(), preSuspended);
    return false;
  }

  let session: OAuthSession;
  try {
    session = await deps.grant(authorityDid);
  } catch (error) {
    if (isSuspensionError(error)) {
      tripAuthoritySuspension(authorityDid, error, deps.now());
    }
    bulkBackoffAuthorityRows([dueRow], deps.now(), error);
    return false;
  }
  return registerSpace(session, row.workspace_uri, space, deps, {
    expectedGeneration: row.generation,
    expectedToken: row.token,
    renewalOnly: true,
  });
}

/**
 * Atomically handles `notifySpaceUpdate#registrationExpired` for an operator space inside `BEGIN IMMEDIATE`:
 * optionally verifies `expectedToken`, sets `renew_at = 0`, clears `dormant_at = NULL`, refreshes `last_activity_at`
 * and `last_space_rev`, and emits a wake row in the same transaction; notifies listeners after commit and starts
 * a serialized background renewal.
 */
export function handleRegistrationExpiredNotice(
  space: string,
  spaceRev: string,
  deps: SweepDeps = registrationDeps,
  expectedToken?: string,
): void {
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  const nowMs = deps.now();
  db.transaction(() => {
    const row = db
      .prepare(
        `SELECT token, last_activity_at, last_space_rev
         FROM notification_registration
         WHERE service_ref = ? AND space_uri = ?`,
      )
      .get(serviceRef, space) as
      | { token: string; last_activity_at: number; last_space_rev: string | null }
      | undefined;
    if (expectedToken !== undefined) {
      if (!row || row.token.length === 0 || !constantTimeStringEqual(expectedToken, row.token)) {
        throw new WebhookAuthError();
      }
    }
    if (row) {
      const nextActivity = normalizeActivityTimestamp(row.last_activity_at, nowMs);
      const nextSpaceRev =
        row.last_space_rev === null || spaceRev > row.last_space_rev ? spaceRev : row.last_space_rev;
      db.prepare(
        `UPDATE notification_registration
         SET renew_at = 0,
             dormant_at = NULL,
             last_activity_at = ?,
             last_space_rev = ?
         WHERE service_ref = ? AND space_uri = ?`,
      ).run(nextActivity, nextSpaceRev, serviceRef, space);
    }
    insertWriteNotificationInTx(db, { space, repo: "", repoRev: spaceRev }, Math.floor(nowMs / 1000));
  }).immediate();
  notifySpaceListeners();

  const renewal = renewSpaceRegistration(space, deps).catch(() => undefined).finally(() => {
    pendingAsyncRenewals.delete(renewal);
  });
  pendingAsyncRenewals.add(renewal);
}

/**
 * Handles `notifySpaceUpdate#spaceDeleted` for an operator space (`D12.3.3`): never purges on webhook alone.
 * Restores the workspace authority's grant and confirms via `authorizeSpaceSync`:
 * - `"deleted"`: authority confirmed `SpaceDeleted` and the fenced atomic purge removed the matching registration.
 * - `"live"`: space exists and is live (or was replaced by a newer registration while confirmation was in flight).
 * - `"blocked"`: non-transient human-intervention condition (`isSuspensionError` or `AuthorityReauthorizationRequiredError`);
 *   recorded in `notification_registration_failure` while leaving registration intact (caller returns HTTP 200).
 * - `"unavailable"`: transient error (network/timeout/5xx); registration left intact so caller returns retryable HTTP 503.
 */
export async function handleSpaceDeletedNotice(
  space: string,
  deps: Pick<SweepDeps, "grant" | "confirmSpaceDeleted"> & Partial<Pick<SweepDeps, "now">> = registrationDeps,
  expected?: { expectedToken?: string; expectedGeneration?: number },
): Promise<SpaceDeletedOutcome> {
  return withSpaceRegistrationLock(space, async () => {
    const authorityDid = requireSpaceAuthority(space);
    const nowMs = deps.now?.() ?? Date.now();
    let deleted = false;
    try {
      const session = await deps.grant(authorityDid);
      const confirm = deps.confirmSpaceDeleted ?? confirmDeletedWithGrant;
      deleted = await confirm(session, space);
    } catch (error) {
      if (isSuspensionError(error) || isAuthorityReauthError(error)) {
        if (isSuspensionError(error)) {
          tripAuthoritySuspension(authorityDid, error, nowMs);
        }
        const db = getRawDb();
        const serviceRef = getConfig().operatorServiceRef;
        db.transaction(() => {
          const extant = db
            .prepare("SELECT token, generation, workspace_uri FROM notification_registration WHERE service_ref = ? AND space_uri = ?")
            .get(serviceRef, space) as { token: string; generation: number; workspace_uri: string | null } | undefined;
          if (!extant) return;
          if (expected?.expectedToken !== undefined && expected.expectedToken !== "" && extant.token !== expected.expectedToken) {
            return;
          }
          if (expected?.expectedGeneration !== undefined && extant.generation !== expected.expectedGeneration) {
            return;
          }
          const prior = db
            .prepare("SELECT failures, workspace_uri FROM notification_registration_failure WHERE space_uri = ?")
            .get(space) as { failures: number; workspace_uri: string } | undefined;
          const failures = (prior?.failures ?? 0) + 1;
          const retryIn = Math.max(
            AUTHORITY_SUSPENDED_BACKOFF_MS,
            Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS),
          );
          const failureWorkspace = extant.workspace_uri ?? prior?.workspace_uri ?? space;
          db.prepare(
            `INSERT INTO notification_registration_failure (space_uri, workspace_uri, failures, next_attempt_at, last_error)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(space_uri) DO UPDATE SET
               workspace_uri = excluded.workspace_uri,
               failures = excluded.failures,
               next_attempt_at = excluded.next_attempt_at,
               last_error = excluded.last_error`,
          ).run(space, failureWorkspace, failures, nowMs + retryIn, describeRepoFailure(error));
        }).immediate();
        return "blocked";
      }
      return "unavailable";
    }
    if (!deleted) {
      markAuthorityHealthy(authorityDid, nowMs);
      return "live";
    }
    const purged = purgeSpaceNotifications(
      space,
      expected
        ? {
            expectedToken: expected.expectedToken,
            expectedGeneration: expected.expectedGeneration,
          }
        : undefined,
    );
    if (!purged) return "live";
    dropMemberList(space);
    return "deleted";
  });
}

export type SweepReport = { registered: number; failed: number; skipped: Array<{ workspace: string; reason: string }> };

/**
 * Fast SQL-first renewal sweep (`60s` cadence in `main.ts`):
 * - Normalizes any non-leased dormant row whose `renew_at` is far in the future after a backward clock rollback.
 * - Queries due, non-leased rows; parks healthy quiet rows dormant (`dormant_at = now, renew_at = now + 6h`) with
 *   zero grant restores and zero PDS requests; renews remaining active/expired/safety-net rows with bounded concurrency.
 */
export async function sweepDueRegistrations(deps: SweepDeps = registrationDeps): Promise<SweepReport | null> {
  if (adminMutationsPaused() || dueSweepInFlight) return null;
  const serviceRef = getConfig().operatorServiceRef;
  const idleWindowMs = effectiveIdleWindowMs(deps);
  const idleSafetyRenewMs = effectiveIdleSafetyRenewMs(deps);

  const normalizeDormantRollbacks = (nowMs: number) => {
    getRawDb()
      .prepare(
        `UPDATE notification_registration
         SET renew_at = ?, dormant_at = ?, last_activity_at = MIN(last_activity_at, ?)
         WHERE service_ref = ?
           AND dormant_at IS NOT NULL
           AND renew_at > ?
           AND (renew_lease_until IS NULL OR renew_lease_until <= ?)`,
      )
      .run(
        nowMs + idleSafetyRenewMs,
        nowMs,
        nowMs,
        serviceRef,
        nowMs + idleSafetyRenewMs + DORMANT_ROLLBACK_SKEW_MS,
        nowMs,
      );
  };

  const queryDueRows = (nowMs: number): DueSweepRow[] =>
    getRawDb()
      .prepare(
        `SELECT r.space_uri, r.workspace_uri, r.token, r.generation,
                r.expires_at, r.renew_at, r.last_activity_at, r.dormant_at,
                CASE WHEN f.space_uri IS NOT NULL THEN 1 ELSE 0 END AS has_failure
         FROM notification_registration r
         LEFT JOIN notification_registration_failure f ON f.space_uri = r.space_uri
         WHERE r.service_ref = ?
           AND (r.token = '' OR r.renew_at <= ?)
           AND COALESCE(f.next_attempt_at, 0) <= ?
           AND (r.renew_lease_until IS NULL OR r.renew_lease_until <= ?)
         ORDER BY r.space_uri`,
      )
      .all(serviceRef, nowMs, nowMs, nowMs) as DueSweepRow[];

  const initialNow = deps.now();
  normalizeDormantRollbacks(initialNow);
  const initialDue = queryDueRows(initialNow);
  if (initialDue.length === 0) {
    return { registered: 0, failed: 0, skipped: [] };
  }

  dueSweepInFlight = true;
  const leaseToken = randomUUID();
  const acquired = claimLease(RENEW_SWEEP_LEASE, leaseToken, RENEW_LEASE_SECONDS, Math.floor(deps.now() / 1000));
  if (!acquired) {
    dueSweepInFlight = false;
    return null;
  }

  const refreshRenewLease = () => {
    try {
      getRawDb()
        .prepare("UPDATE oauth_request_lock SET expires_at = ? WHERE name = ? AND token = ?")
        .run(Math.floor(deps.now() / 1000) + RENEW_LEASE_SECONDS, RENEW_SWEEP_LEASE, leaseToken);
    } catch {
      // Best-effort heartbeat; if DB is closing, the sweep's own queries surface it.
    }
  };
  const heartbeat = setInterval(refreshRenewLease, RENEW_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    const sweepNow = deps.now();
    normalizeDormantRollbacks(sweepNow);
    const dueRows = queryDueRows(sweepNow);
    const report: SweepReport = { registered: 0, failed: 0, skipped: [] };
    if (dueRows.length === 0) return report;

    const renewRows: DueRegistrationRow[] = [];
    for (const row of dueRows) {
      if (
        isParkEligible(
          {
            token: row.token,
            hasFailure: row.has_failure === 1,
            dormant_at: row.dormant_at,
            expires_at: row.expires_at,
            last_activity_at: row.last_activity_at,
          },
          sweepNow,
          idleWindowMs,
        )
      ) {
        const parked = parkIdleRegistration({
          serviceRef,
          spaceUri: row.space_uri,
          token: row.token,
          generation: row.generation,
          selectedRenewAt: row.renew_at,
          nowMs: sweepNow,
          idleWindowMs,
          idleSafetyRenewMs,
        });
        if (parked) continue;

        // CAS miss: re-query live row + failure state before deciding whether to renew!
        const recheckNow = deps.now();
        const live = getRawDb()
          .prepare(
            `SELECT r.space_uri, r.workspace_uri, r.token, r.generation,
                    r.expires_at, r.renew_at, r.last_activity_at, r.dormant_at, r.renew_lease_until,
                    CASE WHEN f.space_uri IS NOT NULL THEN 1 ELSE 0 END AS has_failure,
                    COALESCE(f.next_attempt_at, 0) AS failure_next_attempt_at
             FROM notification_registration r
             LEFT JOIN notification_registration_failure f ON f.space_uri = r.space_uri
             WHERE r.service_ref = ? AND r.space_uri = ?`,
          )
          .get(serviceRef, row.space_uri) as
          | (DueSweepRow & { renew_lease_until: number | null; failure_next_attempt_at: number })
          | undefined;
        if (!live) continue;
        const stillDue = live.token === "" || live.renew_at <= recheckNow;
        const leaseFree = live.renew_lease_until === null || live.renew_lease_until <= recheckNow;
        const backoffClear = live.failure_next_attempt_at <= recheckNow;
        const stillParkable = isParkEligible(
          {
            token: live.token,
            hasFailure: live.has_failure === 1,
            dormant_at: live.dormant_at,
            expires_at: live.expires_at,
            last_activity_at: live.last_activity_at,
          },
          recheckNow,
          idleWindowMs,
        );
        if (stillDue && leaseFree && backoffClear && !stillParkable) {
          renewRows.push({
            space_uri: live.space_uri,
            workspace_uri: live.workspace_uri,
            token: live.token,
            generation: live.generation,
          });
        }
      } else {
        renewRows.push({
          space_uri: row.space_uri,
          workspace_uri: row.workspace_uri,
          token: row.token,
          generation: row.generation,
        });
      }
    }

    if (renewRows.length === 0) return report;

    const byAuthority = new Map<string, DueRegistrationRow[]>();
    for (const row of renewRows) {
      const authorityDid = requireSpaceAuthority(row.space_uri);
      let group = byAuthority.get(authorityDid);
      if (!group) byAuthority.set(authorityDid, (group = []));
      group.push(row);
    }

    for (const [authorityDid, rows] of byAuthority) {
      refreshRenewLease();
      const preSuspended = getAuthoritySuspensionError(authorityDid, deps.now());
      if (preSuspended) {
        report.failed += bulkBackoffAuthorityRows(rows, deps.now(), preSuspended);
        continue;
      }

      let session: OAuthSession;
      try {
        session = await deps.grant(authorityDid);
      } catch (error) {
        if (isSuspensionError(error)) {
          const tripped = tripAuthoritySuspension(authorityDid, error, deps.now());
          report.failed += bulkBackoffAuthorityRows(rows, deps.now(), tripped);
          continue;
        }
        const reason = describeRepoFailure(error);
        const workspaces = new Set(rows.map((row) => row.workspace_uri ?? row.space_uri));
        for (const ws of workspaces) report.skipped.push({ workspace: ws, reason });
        continue;
      }

      const [firstRow, ...restRows] = rows;
      if (!firstRow) continue;

      const firstOk = await registerSpace(session, firstRow.workspace_uri, firstRow.space_uri, deps, {
        expectedGeneration: firstRow.generation,
        expectedToken: firstRow.token,
        renewalOnly: true,
      });
      if (firstOk) report.registered += 1;
      else report.failed += 1;

      const firstSusp = getAuthoritySuspensionError(authorityDid, deps.now());
      if (firstSusp) {
        report.failed += bulkBackoffAuthorityRows(restRows, deps.now(), firstSusp);
        continue;
      }

      const deferredForBulkBackoff: DueRegistrationRow[] = [];
      const outcomes = await mapLimited(restRows, RENEW_CONCURRENCY, async (row) => {
        refreshRenewLease();
        if (getAuthoritySuspensionError(authorityDid, deps.now())) {
          deferredForBulkBackoff.push(row);
          return "suspended" as const;
        }
        return registerSpace(session, row.workspace_uri, row.space_uri, deps, {
          expectedGeneration: row.generation,
          expectedToken: row.token,
          renewalOnly: true,
        });
      });
      const afterRestSusp = getAuthoritySuspensionError(authorityDid, deps.now());
      if (deferredForBulkBackoff.length > 0 && afterRestSusp) {
        report.failed += bulkBackoffAuthorityRows(deferredForBulkBackoff, deps.now(), afterRestSusp);
      }
      for (const outcome of outcomes) {
        if (outcome === "suspended") continue;
        if (outcome) report.registered += 1;
        else report.failed += 1;
      }
    }
    return report;
  } finally {
    clearInterval(heartbeat);
    try {
      getRawDb().prepare("DELETE FROM oauth_request_lock WHERE name = ? AND token = ?").run(RENEW_SWEEP_LEASE, leaseToken);
    } catch {
      // Ignore if DB was closed by test teardown.
    }
    dueSweepInFlight = false;
  }
}

type HeldSpaceSnapshot = {
  space_uri: string;
  hasReg: boolean;
  token: string | null;
  generation: number | null;
};

/** Snapshot of every space of `workspace` currently held in `notification_registration` or `notification_registration_failure`. */
function heldSpaceSnapshots(workspace: string): HeldSpaceSnapshot[] {
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  const regRows = db
    .prepare("SELECT space_uri, token, generation FROM notification_registration WHERE service_ref = ? AND workspace_uri = ?")
    .all(serviceRef, workspace) as Array<{ space_uri: string; token: string; generation: number }>;
  const bySpace = new Map<string, HeldSpaceSnapshot>();
  for (const r of regRows) {
    bySpace.set(r.space_uri, { space_uri: r.space_uri, hasReg: true, token: r.token, generation: r.generation });
  }
  const failRows = db
    .prepare("SELECT space_uri FROM notification_registration_failure WHERE workspace_uri = ?")
    .all(workspace) as Array<{ space_uri: string }>;
  for (const f of failRows) {
    if (!bySpace.has(f.space_uri)) {
      bySpace.set(f.space_uri, { space_uri: f.space_uri, hasReg: false, token: null, generation: null });
    }
  }
  return [...bySpace.values()];
}

async function removeAbsentHeldSpaces(
  session: OAuthSession,
  held: readonly HeldSpaceSnapshot[],
  activeSpaceSet: ReadonlySet<string>,
): Promise<void> {
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  for (const item of held) {
    if (activeSpaceSet.has(item.space_uri)) continue;
    if (item.hasReg) {
      await unregisterSpace(session, item.space_uri, {
        ...(item.token !== null ? { expectedToken: item.token } : {}),
        ...(item.generation !== null ? { expectedGeneration: item.generation } : {}),
      });
    } else {
      db.prepare(
        `DELETE FROM notification_registration_failure
         WHERE space_uri = ?
           AND NOT EXISTS (SELECT 1 FROM notification_registration WHERE service_ref = ? AND space_uri = ?)`,
      ).run(item.space_uri, serviceRef, item.space_uri);
    }
  }
}

/**
 * Discovery backfill and reconciliation sweep: for every journaled workspace, discovers active spaces, registers any space
 * whose registration is missing or due (except park-eligible idle rows and those waiting out failure backoff), and drops
 * registrations for spaces no longer active using two-sided monotonic archive-seq & `(token, generation)` fencing.
 */
export async function sweepRegistrations(deps: SweepDeps = registrationDeps): Promise<SweepReport | null> {
  if (adminMutationsPaused()) return null;
  if (!claimLease(SWEEP_LEASE, randomUUID(), SWEEP_INTERVAL_SECONDS, Math.floor(deps.now() / 1000))) return null;
  const serviceRef = getConfig().operatorServiceRef;
  const idleWindowMs = effectiveIdleWindowMs(deps);
  const dueWorkspaceRows = (wsUri: string): DueRegistrationRow[] =>
    getRawDb()
      .prepare(
        `SELECT space_uri, workspace_uri, token, generation
         FROM notification_registration
         WHERE service_ref = ? AND workspace_uri = ?`,
      )
      .all(serviceRef, wsUri) as DueRegistrationRow[];

  const report: SweepReport = { registered: 0, failed: 0, skipped: [] };
  for (const { authorityDid, uri } of deps.workspaces()) {
    const preSuspended = getAuthoritySuspensionError(authorityDid, deps.now());
    if (preSuspended) {
      bulkBackoffAuthorityRows(dueWorkspaceRows(uri), deps.now(), preSuspended);
      report.skipped.push({ workspace: uri, reason: describeRepoFailure(preSuspended) });
      continue;
    }
    // Capture monotonic archive seq and held `(token, generation)` snapshots BEFORE reading the directory.
    const snapshotArchiveSeq = currentArchiveSeq();
    const held = heldSpaceSnapshots(uri);
    let session: OAuthSession;
    let spaces: string[];
    try {
      session = await deps.grant(authorityDid);
      spaces = await deps.activeSpaces(session, uri);
    } catch (error) {
      if (isSuspensionError(error)) {
        const tripped = tripAuthoritySuspension(authorityDid, error, deps.now());
        bulkBackoffAuthorityRows(dueWorkspaceRows(uri), deps.now(), tripped);
      }
      report.skipped.push({ workspace: uri, reason: describeRepoFailure(error) });
      continue;
    }

    const stageOrRenewSpace = (space: string): Promise<boolean> => {
      const existing = getRegistrationSnapshot(space);
      if (existing) {
        return registerSpace(session, uri, space, deps, {
          expectedGeneration: existing.generation,
          expectedToken: existing.token,
          renewalOnly: true,
        });
      }
      return registerSpace(session, uri, space, deps, {
        discoveredArchiveSeq: snapshotArchiveSeq,
      });
    };

    const dueSpaces = spaces.filter((space) => isDue(space, deps.now(), idleWindowMs));
    const [firstDue, ...restDue] = dueSpaces;
    if (firstDue) {
      const firstOk = await stageOrRenewSpace(firstDue);
      if (firstOk) report.registered += 1;
      else report.failed += 1;

      const firstSusp = getAuthoritySuspensionError(authorityDid, deps.now());
      if (firstSusp) {
        const restSet = new Set(restDue);
        report.failed += bulkBackoffAuthorityRows(
          dueWorkspaceRows(uri).filter((row) => restSet.has(row.space_uri)),
          deps.now(),
          firstSusp,
        );
        continue;
      }

      const deferredSpaces: string[] = [];
      const outcomes = await mapLimited(restDue, RENEW_CONCURRENCY, async (space) => {
        if (getAuthoritySuspensionError(authorityDid, deps.now())) {
          deferredSpaces.push(space);
          return "suspended" as const;
        }
        return stageOrRenewSpace(space);
      });
      const afterSusp = getAuthoritySuspensionError(authorityDid, deps.now());
      if (deferredSpaces.length > 0 && afterSusp) {
        const deferredSet = new Set(deferredSpaces);
        report.failed += bulkBackoffAuthorityRows(
          dueWorkspaceRows(uri).filter((row) => deferredSet.has(row.space_uri)),
          deps.now(),
          afterSusp,
        );
        continue;
      }
      for (const ok of outcomes) {
        if (ok === "suspended") continue;
        if (ok) report.registered += 1;
        else report.failed += 1;
      }
    }
    await removeAbsentHeldSpaces(session, held, new Set(spaces));
  }
  return report;
}

/**
 * Synchronously refreshes change-notice registrations across all active spaces of `workspace` using `session`
 * (ignoring failure backoff timers so post-deactivation / post-reauthorization reactivation restores realtime
 * coverage before `WorkspaceClient.reactivateGroup` leaves `reauthorizing_operator`), using two-sided monotonic
 * archive-seq & `(token, generation)` snapshot fencing.
 */
export async function refreshWorkspaceRegistrations(
  session: OAuthSession,
  workspace: string,
  deps: SweepDeps = registrationDeps,
): Promise<{ registered: number; failed: number }> {
  markAuthorityHealthy(session.did, deps.now());
  const snapshotArchiveSeq = currentArchiveSeq();
  const held = heldSpaceSnapshots(workspace);
  const spaces = await deps.activeSpaces(session, workspace);
  const outcomes = await mapLimited(spaces, RENEW_CONCURRENCY, (space) => {
    const existing = getRegistrationSnapshot(space);
    if (existing) {
      return registerSpace(session, workspace, space, deps, {
        expectedGeneration: existing.generation,
        expectedToken: existing.token,
        renewalOnly: true,
        markActive: true,
        forceRenew: true,
      });
    }
    return registerSpace(session, workspace, space, deps, {
      markActive: true,
      discoveredArchiveSeq: snapshotArchiveSeq,
    });
  });
  await removeAbsentHeldSpaces(session, held, new Set(spaces));
  let registered = 0;
  let failed = 0;
  for (const ok of outcomes) {
    if (ok) registered += 1;
    else failed += 1;
  }
  return { registered, failed };
}

/**
 * Refreshes change-notice registrations across all workspaces governed by `authorityDid` after `/authority/callback`
 * persists a replacement shared OAuth grant (`purpose.kind === "reauthorize"`).
 */
export async function refreshAuthorityWorkspaceRegistrations(
  authorityDid: string,
  deps: SweepDeps = registrationDeps,
): Promise<void> {
  if (adminMutationsPaused()) return;
  markAuthorityHealthy(authorityDid, deps.now());
  const session = await deps.grant(authorityDid);
  const knownUris = deps
    .workspaces()
    .filter((ws) => ws.authorityDid === authorityDid)
    .map((ws) => ws.uri);
  if (knownUris.length === 0) {
    const defaultWs = workspaceUri(authorityDid);
    if (await spaceExists(session, defaultWs)) {
      knownUris.push(defaultWs);
    }
  }
  for (const uri of new Set(knownUris)) {
    await refreshWorkspaceRegistrations(session, uri, deps);
  }
}

export type RegistrationProblem = { space: string; failures: number; error?: string; nextAttemptAt?: string; expiredAt?: string };

/**
 * The workspace's spaces whose registration failed since it last succeeded, or ran out while warm or past its
 * dormant safety-net renewal deadline (`dormant_at IS NULL OR renew_at <= now`).
 */
export function registrationProblems(workspace: string, now = Date.now()): RegistrationProblem[] {
  const db = getRawDb();
  const failed = db
    .prepare("SELECT space_uri, failures, next_attempt_at, last_error FROM notification_registration_failure WHERE workspace_uri=? ORDER BY space_uri")
    .all(workspace) as Array<{ space_uri: string; failures: number; next_attempt_at: number; last_error: string }>;
  const lapsed = new Map(
    (
      db
        .prepare(
          `SELECT space_uri, expires_at
           FROM notification_registration
           WHERE workspace_uri = ?
             AND expires_at > 0
             AND expires_at <= ?
             AND (dormant_at IS NULL OR renew_at <= ?)`,
        )
        .all(workspace, now, now) as Array<{ space_uri: string; expires_at: number }>
    ).map((row) => [row.space_uri, row.expires_at]),
  );
  const problems: RegistrationProblem[] = failed.map((row) => ({
    space: row.space_uri,
    failures: row.failures,
    error: row.last_error,
    nextAttemptAt: new Date(row.next_attempt_at).toISOString(),
    ...(lapsed.has(row.space_uri) ? { expiredAt: new Date(lapsed.get(row.space_uri)!).toISOString() } : {}),
  }));
  for (const [space, expiresAt] of lapsed) {
    if (!failed.some((row) => row.space_uri === space)) {
      problems.push({ space, failures: 0, expiredAt: new Date(expiresAt).toISOString() });
    }
  }
  return problems;
}

function isDue(space: string, now: number, idleWindowMs: number = IDLE_REGISTRATION_WINDOW_MS): boolean {
  const db = getRawDb();
  const failure = db
    .prepare("SELECT next_attempt_at FROM notification_registration_failure WHERE space_uri=?")
    .get(space) as { next_attempt_at: number } | undefined;
  if (failure && failure.next_attempt_at > now) return false;
  const registration = db
    .prepare(
      `SELECT token, renew_at, expires_at, dormant_at, last_activity_at, renew_lease_until
       FROM notification_registration
       WHERE service_ref = ? AND space_uri = ?`,
    )
    .get(getConfig().operatorServiceRef, space) as
    | {
        token: string;
        renew_at: number;
        expires_at: number;
        dormant_at: number | null;
        last_activity_at: number;
        renew_lease_until: number | null;
      }
    | undefined;
  if (!registration) return true;
  if (registration.renew_lease_until !== null && registration.renew_lease_until > now) return false;
  if (registration.token === "" || registration.expires_at === 0) return true;
  if (registration.renew_at > now) return false;
  if (
    isParkEligible(
      {
        token: registration.token,
        hasFailure: Boolean(failure),
        dormant_at: registration.dormant_at,
        expires_at: registration.expires_at,
        last_activity_at: registration.last_activity_at,
      },
      now,
      idleWindowMs,
    )
  ) {
    return false;
  }
  return true;
}

function extractJwtClaims(token: string): { iat: number; exp: number } | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const decoded: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    const { iat, exp } = decoded as { iat?: unknown; exp?: unknown };
    if (typeof iat !== "number" || !Number.isFinite(iat) || typeof exp !== "number" || !Number.isFinite(exp) || exp <= iat) {
      return null;
    }
    return { iat, exp };
  } catch {
    return null;
  }
}

async function registerWithGrant(session: OAuthSession, space: string, notify: SpaceNotifyTarget): Promise<RegistrationOutcome> {
  const credential = await mintSpaceCredential(session, space, { notify });
  const claims = extractJwtClaims(credential.token);
  const ttlMs = claims ? Math.max(0, (claims.exp - claims.iat) * 1000) : (credentialLifetimeMs(credential.token) ?? SPACE_CREDENTIAL_LIFETIME_MS);
  const expiresAt = claims ? claims.exp * 1000 : credential.expiresAt;
  return {
    expiresAt,
    ttlMs,
    ...(credential.spaceRev !== undefined ? { spaceRev: credential.spaceRev } : {}),
  };
}

async function confirmDeletedWithGrant(session: OAuthSession, space: string): Promise<boolean> {
  try {
    await mintSpaceCredential(session, space);
    return false;
  } catch (error) {
    if (isSpaceDeleted(error)) return true;
    throw error;
  }
}

function hasRegistration(space: string): boolean {
  return Boolean(
    getRawDb()
      .prepare("SELECT 1 FROM notification_registration WHERE service_ref=? AND space_uri=? AND expires_at > 0 AND token != ''")
      .get(getConfig().operatorServiceRef, space),
  );
}

async function syncReconciledInboxRegistrations(actor: OperatorActor, deps: RegistrationDeps): Promise<void> {
  const installs = await allInstalls(actor);
  for (const install of [...installs.values()].sort((left, right) => left.subject.localeCompare(right.subject))) {
    const inbox = appInboxUri(actor.workspace.authorityDid, actor.workspace.skey, install.subject);
    if (install.active) {
      if (hasRegistration(inbox)) continue;
      if ((await appInboxState(actor.session, inbox)) === "present") {
        await registerSpace(actor.session, actor.workspace.uri, inbox, deps, { markActive: true, allowUnarchive: true });
      }
    } else if (isRegisteredSpace(inbox)) {
      await unregisterSpace(actor.session, inbox);
    }
  }
}

async function syncReconciledExtensionRegistrations(actor: OperatorActor, deps: RegistrationDeps): Promise<void> {
  const extInstalls = await allExtInstalls(actor);
  for (const install of [...extInstalls.values()].sort((left, right) => left.extId.localeCompare(right.extId))) {
    if (install.active) {
      if (hasRegistration(install.space)) continue;
      if (await spaceExists(actor.session, install.space)) {
        await registerSpace(actor.session, actor.workspace.uri, install.space, deps, { markActive: true, allowUnarchive: true });
      }
    } else if (isRegisteredSpace(install.space)) {
      await unregisterSpace(actor.session, install.space);
    }
  }
}

async function activeWorkspaceSpaces(session: OAuthSession, workspace: string): Promise<string[]> {
  const ref = parseWorkspaceRef(workspace);
  const actor: OperatorActor = { did: session.did, session, workspace: ref, canRecoverOperations: false };
  const [channels, installs, extInstalls] = await Promise.all([
    directoryRecords(actor),
    activeInstalls(actor),
    activeExtInstalls(actor),
  ]);
  const openChannels = channels.filter(({ value }) => value.visibility !== "archived");
  const inboxes: string[] = [];
  for (const install of [...installs.values()].sort((left, right) => left.subject.localeCompare(right.subject))) {
    const inbox = appInboxUri(ref.authorityDid, ref.skey, install.subject);
    if ((await appInboxState(session, inbox)) === "present") inboxes.push(inbox);
  }
  const extSpaces: string[] = [];
  for (const install of [...extInstalls.values()].sort((left, right) => left.extId.localeCompare(right.extId))) {
    try {
      if (await spaceExists(session, install.space)) extSpaces.push(install.space);
    } catch (error) {
      if (!isScopeMissingError(error)) throw error;
    }
  }
  return [
    groupMetaUri(ref.authorityDid),
    groupMembersUri(ref.authorityDid),
    workspace,
    inboxUri(ref.authorityDid, ref.skey),
    ...openChannels.map(({ value }) => channelUri(ref.authorityDid, value.skey)),
    ...inboxes,
    ...extSpaces,
  ];
}
