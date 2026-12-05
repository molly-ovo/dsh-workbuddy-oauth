/**
 * Credential resolution for the provider and shim.
 *
 * The ported shim and adapter were written against connect's
 * `WorkBuddyCredentialStore`, which resolves a desktop-app credential and
 * refreshes it. This module presents the same narrow surface — `resolve()` —
 * on top of this plugin's own OAuth credentials ({@link ./credentials.ts}),
 * so the ported code needed no changes to its credential handling.
 *
 * ## Why a thin adapter instead of changing the ported code
 *
 * Keeping the seam identical means the parts that were verified against the
 * live upstream (header construction, chat body preparation, error
 * classification) stay untouched, and only the *source of the credential*
 * differs. That is the whole point of this plugin.
 *
 * ## Single account in Phase 1
 *
 * `resolve()` returns the account that should serve the next request. Phase 1
 * has exactly one decision — when several credentials exist, prefer one whose
 * token is still valid, and fall back to the lexicographically first so the
 * choice is stable rather than arbitrary. Token selection *per conversation*
 * (affinity) and health-based rotation are Phase 2 concerns; leaving them out
 * here keeps this module honest about what it does.
 *
 * @module dsh-workbuddy-oauth/store
 */

import {
  credentialPath,
  displayNameOf,
  isExpired,
  listCredentials,
  readCredential,
  writeCredential,
  type WorkBuddyCredential,
} from './credentials.ts'
import { disabledUids } from './account-state.ts'
import { readCooldowns, writeCooldown, clearCooldown } from './cooldown-state.ts'
import type { WorkBuddyRegion } from './region.ts'
import { refreshCredential, needsRefresh } from './refresh.ts'

/** Thrown when no usable credential exists; the shim maps this to HTTP 401. */
export class NotSignedInError extends Error {
  constructor(message = '尚未登录 WorkBuddy。请先执行 /wb-login 完成登录。') {
    super(message)
    this.name = 'NotSignedInError'
  }
}

/** Options for {@link CredentialStore.resolve}. */
export interface ResolveOptions {
  /**
   * Accounts that must not be chosen, typically the ones this same request has
   * already failed on.
   *
   * Written as an exclusion rather than "give me account N" on purpose: the
   * shim knows which uids it already tried, not which one is next. The store
   * keeps ownership of *selection* (region, disabled, cooldown, ring order) and
   * only narrows the candidate set.
   */
  exclude?: readonly string[]
}

/** What the ported code needs from a credential store. */
export interface CredentialStore {
  /**
   * Resolve the credential to serve the next request; refreshes if needed.
   *
   * @param sessionKey - optional conversation identity. When given, and an
   *   account is already pinned to it and still selectable, that account wins —
   *   so one conversation keeps one account instead of hopping mid-turn.
   * @param options - see {@link ResolveOptions}; used to fail a request over to
   *   a different account without the caller having to name one.
   */
  resolve(sessionKey?: string, options?: ResolveOptions): Promise<WorkBuddyCredential>
  /**
   * Record a measured credit balance for one account, or clear it with
   * `undefined`.
   *
   * The store never calls the billing endpoint itself: it holds no upstream
   * client, and a selection path that awaited a network round trip would put
   * the billing API on the critical path of every message. The caller measures
   * on a timer and hands the number over; selection only reads the snapshot.
   */
  noteCredits?(uid: string, remain: number | undefined): void
  /** The current credential without refreshing, or `undefined` when none. */
  current(): Promise<WorkBuddyCredential | undefined>
  /**
   * Mark one account as failed, cooling it out of selection until `untilMs`.
   *
   * The store does not decide *how long* a failure cools an account — it only
   * records the deadline, so it needs no knowledge of the upstream's error
   * vocabulary. The shim (which already classifies upstream failures) computes
   * the deadline and hands it over.
   */
  noteFailure(uid: string, untilMs: number): void
  /**
   * Drop `uid`'s cooldown, in memory and on disk.
   *
   * Called after a successful sign-in: a fresh credential is a different
   * session, so a park recorded for the old one (for example a revoked session
   * that needed re-login) no longer describes it. Without this the account
   * stays out of selection for the rest of the park even though the user just
   * fixed it by signing in.
   */
  clearFailure(uid: string): Promise<void>
}

/** How long a conversation keeps its pinned account without a request. */
const SESSION_AFFINITY_TTL_MS = 30 * 60_000

/**
 * Rotating selection: pick the next ready account in ring order.
 *
 * The single-account rule is stable here because a one-account pool always
 * answers that account; rotation only becomes visible with two or more. Order
 * of preference within one call:
 *
 * 1. unexpired token: choosing an expired one would spend a refresh cycle (and
 *    a rotation) on a request that another account could serve as-is;
 * 2. not currently cooled out (a recently failed account stays parked);
 * 3. not known to be out of credit: an account whose measured balance is zero
 *    is skipped while another ready account has credit, because a paid model
 *    can only answer `14018` on it. Unknown balances count as usable;
 * 4. ring order from `cursor`, so load spreads instead of always hitting the
 *    lexicographically-first account.
 *
 * When *every* account is cooled out, the soonest-to-recover account is served
 * anyway — refusing would leave the whole pool unusable until a timer fires,
 * and for a personal install a short wait on the least-bad account is better
 * than a hard failure.
 *
 * Pure, and exported so the rule is testable without touching the filesystem.
 * `credentials` are already filtered to one region by the caller: a credential
 * is only ever valid for its own upstream host, so presenting a domestic token
 * to the international service (or vice versa) is an authentication failure,
 * and the caller knows which endpoint it is about to call.
 *
 * @returns the chosen credential and the next cursor, or `undefined` when none.
 */
export function chooseRotating(
  credentials: readonly WorkBuddyCredential[],
  cursor: number,
  cooldownUntilMs: ReadonlyMap<string, number>,
  now: number = Date.now(),
  creditRemain: ReadonlyMap<string, number> = new Map(),
): { credential: WorkBuddyCredential; nextCursor: number } | undefined {
  if (credentials.length === 0) return undefined
  const live = credentials.filter((credential) => !isExpired(credential, 0, now))
  const base = live.length > 0 ? live : credentials
  const ready = base.filter((credential) => (cooldownUntilMs.get(credential.uid) ?? 0) <= now)
  if (ready.length > 0) {
    // Credit tier: an account known to be at zero cannot serve a paid model, so
    // it must not take a turn in the ring while another ready account has
    // credit. An *unknown* balance counts as usable — reading a missing number
    // as zero would silently shrink the pool to whichever accounts happened to
    // have been polled.
    const funded = ready.filter((credential) => (creditRemain.get(credential.uid) ?? 1) > 0)
    const pool = funded.length > 0 ? funded : ready
    const index = ((cursor % pool.length) + pool.length) % pool.length
    const credential = pool[index]
    return { credential: credential as WorkBuddyCredential, nextCursor: (index + 1) % pool.length }
  }
  // Everything is cooled out: serve the soonest-to-recover account rather than
  // none. Recovery order, not ring order — the ring is irrelevant when no one is
  // ready.
  const soonest = [...base].sort(
    (a, b) => (cooldownUntilMs.get(a.uid) ?? 0) - (cooldownUntilMs.get(b.uid) ?? 0),
  )[0]
  return soonest === undefined ? undefined : { credential: soonest, nextCursor: 0 }
}

/** Options for {@link createCredentialStore}. */
export interface CredentialStoreOptions {
  /**
   * Region this store serves.
   *
   * Each region gets its own store because a credential is only valid against
   * its own upstream host. Without this filter a domestic and an international
   * account would be interchangeable to a store, and the shim would present the
   * wrong region's token.
   */
  region?: WorkBuddyRegion
  /** Clock, injectable for tests. */
  now?: () => number
  /** Refresh hook, injectable for tests. Defaults to {@link refreshCredential}. */
  refresh?: typeof refreshCredential
}

/**
 * Build the credential store the ported shim and adapter consume.
 *
 * `resolve()` refreshes when the chosen token is at or near expiry, and
 * reports {@link NotSignedInError} when nothing is stored — the shim turns that
 * into a 401 carrying the message, so an unconfigured install reports "sign in"
 * rather than an opaque failure.
 */
export function createCredentialStore(options: CredentialStoreOptions = {}): CredentialStore {
  const now = options.now ?? Date.now
  const refresh = options.refresh ?? refreshCredential
  const region = options.region

  // Rotation state and failure cooldowns. Both are per-instance (and therefore
  // per-region, because each region builds its own store). The cooldown map is
  // write-through persisted (see ./cooldown-state.ts): a restart must not
  // resurrect an account that just exhausted its credit, because the failure it
  // would hit is exactly the one the cooldown exists to avoid. The rotation
  // cursor stays in-memory — restarting from the first account is harmless.
  let cursor = 0
  const cooldownUntilMs = new Map<string, number>()
  // The persisted map is loaded in the background rather than awaited in this
  // (synchronous) factory: `resolve`/`current` await this promise before their
  // first selection, so no request is served from a half-loaded map, and a
  // missing or damaged file costs nothing. Entries for the other region's
  // accounts are simply never matched — candidates are filtered per region.
  const cooldownLoaded: Promise<void> = readCooldowns(now())
    .then((loaded) => {
      for (const [uid, until] of loaded) cooldownUntilMs.set(uid, until)
    })
    .catch(() => {})
  // Conversation → account affinity. In-memory and TTL-bounded: a conversation
  // that has been quiet for a while re-picks, which is fine for a personal
  // install. Affinity is deliberately not persisted — its 30-minute TTL does
  // not survive a host restart anyway, since conversations do not either.
  const affinity = new Map<string, { uid: string; expiresAt: number }>()
  // Last measured credit balance per uid. In-memory and deliberately not
  // persisted: it is a hint for ordering, not a ledger, and a stale balance
  // from a previous process would be worse than none — the failure path still
  // parks an account that answers 14018.
  const creditRemain = new Map<string, number>()

  /** Credentials this store may serve: its own region's, when one is set. */
  const candidates = async (): Promise<readonly WorkBuddyCredential[]> => {
    const all = await listCredentials()
    const byRegion = region === undefined ? all : all.filter((credential) => credential.region === region)
    // A disabled account is stored but must not be selected: its token is never
    // spent until re-enabled. Read fresh so a toggle in another window applies
    // on the next selection.
    const disabled = await disabledUids()
    return byRegion.filter((credential) => !disabled.has(credential.uid))
  }

  /** Whether an account may serve a request right now (enabled, not cooled). */
  const selectable = (credential: WorkBuddyCredential): boolean =>
    (cooldownUntilMs.get(credential.uid) ?? 0) <= now()

  /** The account pinned to a conversation, when the pin is still alive. */
  const pinnedUid = (sessionKey: string | undefined): string | undefined => {
    if (sessionKey === undefined) return undefined
    const entry = affinity.get(sessionKey)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= now()) {
      affinity.delete(sessionKey)
      return undefined
    }
    return entry.uid
  }

  const pin = (sessionKey: string | undefined, uid: string): void => {
    if (sessionKey === undefined) return
    affinity.set(sessionKey, { uid, expiresAt: now() + SESSION_AFFINITY_TTL_MS })
  }

  return {
    async current(): Promise<WorkBuddyCredential | undefined> {
      await cooldownLoaded
      const creds = await candidates()
      const chosen = chooseRotating(creds, cursor, cooldownUntilMs, now(), creditRemain)
      if (chosen === undefined) return undefined
      cursor = chosen.nextCursor
      return chosen.credential
    },

    async resolve(sessionKey?: string, options?: ResolveOptions): Promise<WorkBuddyCredential> {
      await cooldownLoaded
      // Candidates this request already failed on are removed before any rule
      // runs: affinity must not hand back an account the caller just rejected,
      // and rotation must not pick it again either. A failure usually also
      // writes a cooldown, which hides the account anyway — this covers the
      // classes that deliberately do not park (a revoked session), where the pin
      // would otherwise keep the same dead account for the rest of the request.
      const excluded = new Set(options?.exclude ?? [])
      const creds = (await candidates()).filter((credential) => !excluded.has(credential.uid))

      // Session affinity first: a conversation keeps its account as long as that
      // account is still selectable. A cooled or disabled account is not served
      // by affinity — that would let a pinned conversation bypass cooldown.
      let chosen: WorkBuddyCredential | undefined
      const pinned = pinnedUid(sessionKey)
      if (pinned !== undefined) {
        chosen = creds.find((credential) => credential.uid === pinned && selectable(credential))
        if (chosen !== undefined) pin(sessionKey, chosen.uid)
      }

      // No live pin: rotate to the next ready account and pin it for this
      // conversation, so the *next* turn in the same conversation keeps it.
      if (chosen === undefined) {
        const rotating = chooseRotating(creds, cursor, cooldownUntilMs, now(), creditRemain)
        if (rotating === undefined) throw new NotSignedInError()
        cursor = rotating.nextCursor
        chosen = rotating.credential
        pin(sessionKey, chosen.uid)
      }

      // A credential with no refresh token cannot be refreshed, so attempting
      // it would fail pointlessly. Serve it and let the upstream reject it,
      // which produces a clearer message ("sign in again") than a refresh
      // failure would.
      if (!needsRefresh(chosen, now())) return chosen

      // Expired or inside the margin: refresh, and re-read on success so the
      // caller gets the committed credential rather than our in-memory guess.
      const outcome = await refresh(chosen.uid)
      if (outcome.status === 'failed') {
        // Refresh failure is reported as a sign-in problem: retrying cannot
        // help, and the user's action is the same either way.
        throw new NotSignedInError(
          `账号 ${displayNameOf(chosen)} 的登录已失效，请重新执行 /wb-login。原因：${outcome.reason}`,
        )
      }
      const refreshed = await readCredential(credentialPath(chosen.uid))
      return refreshed ?? outcome.credential
    },

    noteCredits(uid: string, remain: number | undefined): void {
      if (remain === undefined) creditRemain.delete(uid)
      else creditRemain.set(uid, remain)
    },

    noteFailure(uid: string, untilMs: number): void {
      cooldownUntilMs.set(uid, untilMs)
      // Write-through: the file is what a restart reads back. The write is
      // tracked in `pendingWrites` (see ./cooldown-state.ts) so tests can await
      // it deterministically instead of sleeping; in production nothing waits.
      void writeCooldown(uid, untilMs, now()).catch(() => {})
    },

    async clearFailure(uid: string): Promise<void> {
      cooldownUntilMs.delete(uid)
      await clearCooldown(uid, now()).catch(() => false)
    },
  }
}

/** Persist a freshly signed-in account. */
export async function saveAccount(credential: WorkBuddyCredential): Promise<string> {
  return writeCredential(credential)
}
