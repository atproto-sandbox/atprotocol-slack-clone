import type BetterSqlite3 from "better-sqlite3";
import { getConfig } from "@flock/deployment/config";
import { getRawDb } from "../lib/db";
import { parseDmSpaceUri, parseSpaceUri, requireSpaceAuthority } from "@flock/protocol/keys";
import type { WriteNotification } from "../atproto/write-notification";
import { WebhookAuthError } from "./errors";
import { constantTimeStringEqual } from "./space-notification";

const NOTIFICATION_RETENTION_SECONDS = 7 * 24 * 60 * 60;
const MAX_NOTIFICATIONS_PER_SPACE = 1_000;
const MAX_NOTIFICATIONS_PER_AUTHORITY = 5_000;
const MAX_NOTIFICATIONS_PER_SPACE_TYPE = 50_000;

/** Maximum margin before `expires_at` at which a registration becomes due for renewal (capped at 30% of short TTLs). */
export const RENEW_WITHIN_MS = 3 * 60 * 1000;
const ACTIVITY_FUTURE_CLOCK_SKEW_MS = 60_000;

export function computeRenewWithinMs(ttlMs: number): number {
  return ttlMs > 0 ? Math.min(RENEW_WITHIN_MS, Math.floor(ttlMs * 0.3)) : RENEW_WITHIN_MS;
}

/** Clamps backward clock rollbacks (>60s future skew) while keeping `last_activity_at` monotonic under normal clocks. */
export function normalizeActivityTimestamp(existingLastActivityAt: number, nowMs: number): number {
  if (existingLastActivityAt > nowMs + ACTIVITY_FUTURE_CLOCK_SKEW_MS) return nowMs;
  return Math.max(existingLastActivityAt, nowMs);
}

const noticeListeners = new Set<() => void>();

export function onSpaceNotice(listener: () => void): () => void {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
}

export function notifySpaceListeners(): void {
  for (const listener of [...noticeListeners]) listener();
}

/**
 * Inserts a content-free write/wake notice and enforces all per-space/authority/type retention caps inside an
 * existing `BEGIN IMMEDIATE` transaction. Caller MUST invoke `notifySpaceListeners()` after the transaction commits.
 */
export function insertWriteNotificationInTx(
  db: BetterSqlite3.Database,
  notification: WriteNotification,
  now = Math.floor(Date.now() / 1000),
): void {
  const space = notification.space;
  if (parseDmSpaceUri(space)) {
    throw new Error("DM notifications must never be persisted to SQLite.");
  }
  const type = spaceTypeOf(space);
  // `at:space/<authority>/` as an index range on space_uri: every URI under it sorts from the prefix up to the same text ending in `0`, the next character after `/`.
  const authorityStart = `at:space/${requireSpaceAuthority(space)}/`;
  const authorityEnd = `${authorityStart.slice(0, -1)}0`;
  const { seq } = db.prepare("SELECT COALESCE(MAX(type_seq), 0) + 1 AS seq FROM space_notification WHERE space_type=?").get(type) as { seq: number };
  db.prepare("INSERT INTO space_notification (space_uri,space_type,type_seq,repo_did,rev,notified_at) VALUES (?,?,?,?,?,?)")
    .run(space, type, seq, notification.repo, notification.repoRev, now);
  pruneRaisingTypeFloors("notified_at < ?", now - NOTIFICATION_RETENTION_SECONDS);
  pruneRaisingSpaceFloor(space, type, "id IN (SELECT id FROM space_notification WHERE space_uri=? ORDER BY id DESC LIMIT -1 OFFSET ?)", space, MAX_NOTIFICATIONS_PER_SPACE);
  pruneRaisingTypeFloors("id IN (SELECT id FROM space_notification WHERE space_uri >= ? AND space_uri < ? ORDER BY id DESC LIMIT -1 OFFSET ?)", authorityStart, authorityEnd, MAX_NOTIFICATIONS_PER_AUTHORITY);
  pruneRaisingTypeFloors("space_type=? AND type_seq <= ?", type, seq - MAX_NOTIFICATIONS_PER_SPACE_TYPE);
  // A space's own floor at or below its type's says nothing the type's does not.
  db.prepare(`DELETE FROM space_notification_space_floor WHERE space_type=?
    AND floor <= COALESCE((SELECT floor FROM space_notification_type_floor WHERE space_type=?), 0)`).run(type, type);
}

/**
 * Stores a content-free write/wake notice for operator-registered spaces. DM spaces are never persisted in SQLite
 * (`dm-feed-wakes.ts` handles DM wakes in memory). Notices older than a week go, and so do those past the newest
 * 1,000 for the space, the newest 5,000 for its authority and the newest 50,000 of its space type. Whatever is pruned
 * raises a floor, per type or per space, so a cursor below it is answered with a reset instead of silently missing a change.
 */
export function recordWriteNotification(notification: WriteNotification, now = Math.floor(Date.now() / 1000)): void {
  if (parseDmSpaceUri(notification.space)) {
    throw new Error("DM notifications must never be persisted to SQLite.");
  }
  const db = getRawDb();
  db.transaction(() => {
    insertWriteNotificationInTx(db, notification, now);
  }).immediate(); // A writer from the start: it reads before it writes, and a reader upgraded after another process committed would fail, losing the notice.
  notifySpaceListeners();
}

/** Emits a synthetic wake row for an operator space (e.g. `#repoRemoved`, `#registrationExpired`, or `spaceRev` gap catch-up). */
export function recordSpaceWake(space: string, repo = "", rev = "", now = Math.floor(Date.now() / 1000)): void {
  recordWriteNotification({ space, repo, repoRev: rev }, now);
}

/**
 * Atomically authenticates `(service_ref, space_uri, token)` inside `BEGIN IMMEDIATE`, records the write/wake notice,
 * advances `last_space_rev`, updates `last_activity_at` (with >60s future-clock clamp), clears `dormant_at`, and wakes
 * any dormant registration back onto a TTL-aware warm renewal schedule.
 */
export function recordOperatorWebhookWrite(params: {
  space: string;
  token: string;
  repo: string;
  repoRev: string;
  spaceRev: string;
  nowMs?: number;
}): void {
  const nowMs = params.nowMs ?? Date.now();
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  db.transaction(() => {
    const row = db
      .prepare(
        `SELECT token, expires_at, ttl_ms, dormant_at, last_activity_at, last_space_rev
         FROM notification_registration
         WHERE service_ref = ? AND space_uri = ?`,
      )
      .get(serviceRef, params.space) as
      | {
          token: string;
          expires_at: number;
          ttl_ms: number;
          dormant_at: number | null;
          last_activity_at: number;
          last_space_rev: string | null;
        }
      | undefined;
    if (!row || row.token.length === 0 || !constantTimeStringEqual(params.token, row.token)) {
      throw new WebhookAuthError();
    }
    insertWriteNotificationInTx(
      db,
      { space: params.space, repo: params.repo, repoRev: params.repoRev },
      Math.floor(nowMs / 1000),
    );
    const nextActivity = normalizeActivityTimestamp(row.last_activity_at, nowMs);
    const nextSpaceRev =
      row.last_space_rev === null || params.spaceRev > row.last_space_rev ? params.spaceRev : row.last_space_rev;
    if (row.dormant_at !== null) {
      const warmRenewAt = row.expires_at - computeRenewWithinMs(row.ttl_ms);
      const nextRenewAt = warmRenewAt > nowMs ? warmRenewAt : 0;
      db.prepare(
        `UPDATE notification_registration
         SET last_space_rev = ?, last_activity_at = ?, dormant_at = NULL, renew_at = ?
         WHERE service_ref = ? AND space_uri = ?`,
      ).run(nextSpaceRev, nextActivity, nextRenewAt, serviceRef, params.space);
    } else {
      db.prepare(
        `UPDATE notification_registration
         SET last_space_rev = ?, last_activity_at = ?
         WHERE service_ref = ? AND space_uri = ?`,
      ).run(nextSpaceRev, nextActivity, serviceRef, params.space);
    }
  }).immediate();
  notifySpaceListeners();
}

/**
 * Advances `last_space_rev` monotonically on `notification_registration` for this operator's registration,
 * refreshes `last_activity_at` (with rollback clamp), and wakes dormant rows onto their `ttl_ms`-based warm schedule.
 */
export function advanceSpaceRev(space: string, spaceRev: string, nowMs = Date.now()): void {
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  db.transaction(() => {
    const row = db
      .prepare(
        `SELECT expires_at, ttl_ms, dormant_at, last_activity_at, last_space_rev
         FROM notification_registration
         WHERE service_ref = ? AND space_uri = ?`,
      )
      .get(serviceRef, space) as
      | {
          expires_at: number;
          ttl_ms: number;
          dormant_at: number | null;
          last_activity_at: number;
          last_space_rev: string | null;
        }
      | undefined;
    if (!row) return;
    const nextActivity = normalizeActivityTimestamp(row.last_activity_at, nowMs);
    const nextSpaceRev =
      row.last_space_rev === null || spaceRev > row.last_space_rev ? spaceRev : row.last_space_rev;
    if (row.dormant_at !== null) {
      const warmRenewAt = row.expires_at - computeRenewWithinMs(row.ttl_ms);
      const nextRenewAt = warmRenewAt > nowMs ? warmRenewAt : 0;
      db.prepare(
        `UPDATE notification_registration
         SET last_space_rev = ?, last_activity_at = ?, dormant_at = NULL, renew_at = ?
         WHERE service_ref = ? AND space_uri = ?`,
      ).run(nextSpaceRev, nextActivity, nextRenewAt, serviceRef, space);
    } else {
      db.prepare(
        `UPDATE notification_registration
         SET last_space_rev = ?, last_activity_at = ?
         WHERE service_ref = ? AND space_uri = ?`,
      ).run(nextSpaceRev, nextActivity, serviceRef, space);
    }
  }).immediate();
}

/** Notices older than a week, for an instance that has gone quiet and so never reaches the delete inside `recordWriteNotification`. */
export function purgeStaleNotifications(now = Math.floor(Date.now() / 1000)): void {
  getRawDb().transaction(() => pruneRaisingTypeFloors("notified_at < ?", now - NOTIFICATION_RETENTION_SECONDS)).immediate();
}

export type NoticeAnswer = { head: number; changed: Array<{ space: string; cursor: number }>; reset: string[] };

/**
 * What the notices say about followed spaces: `head`, the newest notice id ever assigned; the spaces with a notice newer than
 * their cursor, with their newest; and those to sync again, whose cursor is below what was pruned for them or above `head`
 * (a cursor from another database).
 */
export function readNotices(follow: ReadonlyArray<{ space: string; after: number }>): NoticeAnswer {
  const db = getRawDb();
  const head = (db.prepare("SELECT seq FROM sqlite_sequence WHERE name='space_notification'").get() as { seq: number } | undefined)?.seq ?? 0;
  if (follow.length === 0) return { head, changed: [], reset: [] };
  const spaces = [...new Set(follow.map((entry) => entry.space))];
  const placeholders = spaces.map(() => "?").join(",");
  const newest = new Map((db.prepare(`SELECT space_uri, MAX(id) AS id FROM space_notification WHERE space_uri IN (${placeholders}) GROUP BY space_uri`)
    .all(...spaces) as Array<{ space_uri: string; id: number }>).map((row) => [row.space_uri, row.id]));
  const typeFloors = new Map((db.prepare("SELECT space_type, floor FROM space_notification_type_floor").all() as Array<{ space_type: string; floor: number }>)
    .map((row) => [row.space_type, row.floor]));
  const spaceFloors = new Map((db.prepare(`SELECT space_uri, floor FROM space_notification_space_floor WHERE space_uri IN (${placeholders})`)
    .all(...spaces) as Array<{ space_uri: string; floor: number }>).map((row) => [row.space_uri, row.floor]));
  const answer: NoticeAnswer = { head, changed: [], reset: [] };
  for (const { space, after } of follow) {
    const floor = Math.max(typeFloors.get(spaceTypeOf(space)) ?? 0, spaceFloors.get(space) ?? 0);
    if (after > head || after < floor) answer.reset.push(space);
    else if ((newest.get(space) ?? 0) > after) answer.changed.push({ space, cursor: newest.get(space)! });
  }
  return answer;
}

export type PurgeSpaceNotificationsOptions = {
  expectedToken?: string;
  expectedGeneration?: number;
  expectedAbsence?: boolean;
  recordArchive?: boolean;
};

/**
 * Atomically drops a deleted or archived space's change notices, floor, registration, and failure state inside
 * `BEGIN IMMEDIATE`. Optionally enforces `(expectedToken, expectedGeneration)` or `expectedAbsence` fencing and
 * allocates a strictly monotonic `seq` in `notification_registration_archive` when `recordArchive === true`.
 */
export function purgeSpaceNotifications(space: string, opts?: PurgeSpaceNotificationsOptions): boolean {
  const db = getRawDb();
  const serviceRef = getConfig().operatorServiceRef;
  return db.transaction((): boolean => {
    if (opts?.expectedAbsence === true || opts?.expectedToken !== undefined || opts?.expectedGeneration !== undefined) {
      const row = db
        .prepare("SELECT token, generation FROM notification_registration WHERE service_ref = ? AND space_uri = ?")
        .get(serviceRef, space) as { token: string; generation: number } | undefined;
      if (opts.expectedAbsence === true) {
        if (row) return false;
      } else {
        if (!row) return false;
        if (opts.expectedToken !== undefined && opts.expectedToken !== "" && row.token !== opts.expectedToken) {
          return false;
        }
        if (opts.expectedGeneration !== undefined && row.generation !== opts.expectedGeneration) {
          return false;
        }
      }
    }
    db.prepare("DELETE FROM space_notification WHERE space_uri=?").run(space);
    db.prepare("DELETE FROM space_notification_space_floor WHERE space_uri=?").run(space);
    db.prepare("DELETE FROM notification_registration WHERE space_uri=?").run(space);
    db.prepare("DELETE FROM notification_registration_failure WHERE space_uri=?").run(space);
    if (opts?.recordArchive === true) {
      db.prepare("DELETE FROM notification_registration_archive WHERE space_uri=?").run(space);
      db.prepare("INSERT INTO notification_registration_archive (space_uri) VALUES (?)").run(space);
    }
    return true;
  }).immediate();
}

/** Registrations the authority stopped honoring long ago (`expires_at > 0` leaves newly staged/migrated rows intact); `before` is epoch ms. */
export function purgeExpiredNotificationRegistrations(before: number): void {
  getRawDb().prepare("DELETE FROM notification_registration WHERE expires_at > 0 AND expires_at < ?").run(before);
}

/** How long a registration that ran out is kept, so the admin screen and the reconcile job keep reporting it. */
const EXPIRED_REGISTRATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** The periodic prune, which the reconcile job runs: notices older than a week, and registrations that ran out a month ago. */
export function pruneNotices(now = Date.now()): void {
  purgeStaleNotifications(Math.floor(now / 1000));
  purgeExpiredNotificationRegistrations(now - EXPIRED_REGISTRATION_RETENTION_MS);
}

/** A notice's space type, under which the per-type cap and floor count it. */
function spaceTypeOf(space: string): string {
  return parseSpaceUri(space)?.type ?? "unknown";
}

/** Deletes the notices `where` selects, raising each affected type's floor to the newest of them first. */
function pruneRaisingTypeFloors(where: string, ...params: unknown[]): void {
  const db = getRawDb();
  db.prepare(`INSERT INTO space_notification_type_floor (space_type, floor)
    SELECT space_type, MAX(id) FROM space_notification WHERE ${where} GROUP BY space_type
    ON CONFLICT(space_type) DO UPDATE SET floor=MAX(floor, excluded.floor)`).run(...params);
  db.prepare(`DELETE FROM space_notification WHERE ${where}`).run(...params);
}

/** Deletes the notices `where` selects from one space, raising that space's own floor to the newest of them first. */
function pruneRaisingSpaceFloor(space: string, type: string, where: string, ...params: unknown[]): void {
  const db = getRawDb();
  const pruned = db.prepare(`SELECT MAX(id) AS id FROM space_notification WHERE ${where}`).get(...params) as { id: number | null };
  if (pruned.id === null) return;
  db.prepare(`INSERT INTO space_notification_space_floor (space_uri, space_type, floor) VALUES (?,?,?)
    ON CONFLICT(space_uri) DO UPDATE SET floor=MAX(floor, excluded.floor)`).run(space, type, pruned.id);
  db.prepare(`DELETE FROM space_notification WHERE ${where}`).run(...params);
}
