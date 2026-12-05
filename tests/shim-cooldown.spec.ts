/**
 * Failure-cooldown mapping tests.
 *
 * The mapping is the whole of the "failure backoff" behaviour at this stage:
 * which upstream error classes park an account, and which deliberately do not.
 * Getting it wrong is silent — a mis-mapped class either keeps retrying a dead
 * account (wasting a request each time) or parks accounts for request-shape
 * errors that would fail identically on any account.
 */

import { describe, expect, it } from 'vitest'
import { cooldownForKind, FAILURE_COOLDOWN_MS } from '../src/shim.ts'
describe('cooldownForKind', () => {
  it('cools account-shaped failures', () => {
    for (const kind of ['hard_credit', 'soft_rate', 'server', 'account_restricted'] as const) {
      expect(cooldownForKind(kind, 1000)).toBe(1000 + FAILURE_COOLDOWN_MS[kind])
    }
  })

  it('does not cool request-shape failures', () => {
    // `client` and `not_found` are problems in the request, not the account:
    // rotating to another account would fail identically, so there is nothing
    // to gain from parking the account that happened to be selected.
    expect(cooldownForKind('client', 1000)).toBeUndefined()
    expect(cooldownForKind('not_found', 1000)).toBeUndefined()
  })

  it('does not cool a dead session', () => {
    // A dead session needs a re-login, not a cooldown; parking it would only
    // hide it from selection until the timer ran out, then retry and fail again.
    expect(cooldownForKind('session_dead', 1000)).toBeUndefined()
  })

  it('parks an exhausted account for an hour, not a minute', () => {
    // Credit does not return by waiting: the upstream answers 额度已用尽 and
    // offers a top-up purchase. A one-minute cooldown put the dead account back
    // into rotation every minute, burning a failing request each time. The
    // durations must differ by an order of magnitude because the causes do.
    expect(FAILURE_COOLDOWN_MS.hard_credit).toBe(60 * 60_000)
    expect(FAILURE_COOLDOWN_MS.hard_credit).toBeGreaterThan(FAILURE_COOLDOWN_MS.soft_rate * 10)
  })

  it('parks a restricted account between the two extremes', () => {
    // A restriction is not credit (waiting an hour buys nothing) and not a rate
    // limit (waiting a minute changes nothing either). Half an hour keeps it out
    // of rotation without writing it off for good, and a lift upstream is
    // noticed on the next interval.
    expect(FAILURE_COOLDOWN_MS.account_restricted).toBe(30 * 60_000)
    expect(FAILURE_COOLDOWN_MS.account_restricted).toBeGreaterThan(FAILURE_COOLDOWN_MS.soft_rate)
    expect(FAILURE_COOLDOWN_MS.account_restricted).toBeLessThan(FAILURE_COOLDOWN_MS.hard_credit)
  })

  it('keeps a rate limit short, since it clears on its own', () => {
    expect(FAILURE_COOLDOWN_MS.soft_rate).toBe(60_000)
    expect(FAILURE_COOLDOWN_MS.server).toBe(10_000)
  })

  /**
   * A 429 that names its own reset instant (measured on www.workbuddy.ai: a
   * spent free daily window answers with `data.resetAt` hours away) has to park
   * the account until then, not for the generic minute — otherwise the dead
   * account is back in rotation before the window reopens and every attempt on
   * it is a guaranteed failure.
   */
  describe('a reset instant named by the upstream', () => {
    it('replaces the generic minute', () => {
      expect(cooldownForKind('soft_rate', 1000, 5_000_000)).toBe(5_000_000)
    })

    it('never shortens the park below the generic one', () => {
      // A window that reopens in half a second is still a rate limit: honouring
      // it literally would put the account back into rotation immediately.
      expect(cooldownForKind('soft_rate', 1000, 1500)).toBe(1000 + FAILURE_COOLDOWN_MS.soft_rate)
    })

    it('ignores an instant that is already in the past', () => {
      expect(cooldownForKind('soft_rate', 1000, 500)).toBe(1000 + FAILURE_COOLDOWN_MS.soft_rate)
    })

    it('caps a hostile or malformed instant at a day-ish', () => {
      // A far-future number must not park every account until the process
      // restarts; the user can always re-enable one explicitly.
      expect(cooldownForKind('soft_rate', 0, 1e12)).toBe(26 * 60 * 60_000)
    })

    it('only applies to rate limits, not to credit or restrictions', () => {
      // Credit exhaustion and a restriction have no window of their own; the
      // class-specific durations stay authoritative.
      expect(cooldownForKind('hard_credit', 1000, 5_000_000)).toBe(1000 + FAILURE_COOLDOWN_MS.hard_credit)
      expect(cooldownForKind('account_restricted', 1000, 5_000_000)).toBe(1000 + FAILURE_COOLDOWN_MS.account_restricted)
    })
  })
})
