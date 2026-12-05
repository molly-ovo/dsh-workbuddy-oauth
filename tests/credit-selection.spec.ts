/**
 * Credit-aware rotation tests.
 *
 * Rotation used to be blind: an account with a measured balance of zero kept
 * taking a turn in the ring and answered `14018` to every paid model. On a
 * seven-account pool with five spent accounts that meant most attempts were
 * spent learning the same thing — so selection now skips a known-empty account
 * while another ready account has credit.
 *
 * The distinction that matters throughout is **unknown is not zero**: a balance
 * that was never read, or whose read failed, must leave the account usable.
 * Reading a missing number as zero would silently shrink the pool to whichever
 * accounts happened to have been polled.
 */

import { describe, expect, it } from 'vitest'
import { chooseRotating } from '../src/store.ts'
import type { WorkBuddyCredential } from '../src/credentials.ts'

function credential(uid: string): WorkBuddyCredential {
  return {
    accessToken: `token-${uid}`,
    refreshToken: `refresh-${uid}`,
    // Far future: expiry is not what these cases are about.
    expiresAtMs: 4_102_444_800_000,
    domain: 'workbuddy.ai',
    uid,
    region: 'global',
  }
}

const none = new Map<string, number>()

describe('chooseRotating with a credit snapshot', () => {
  it('behaves exactly as before when no balance has been measured', () => {
    // The default map is empty, which is the shape every existing caller and
    // test uses — unknown balances must not change the ring.
    const creds = [credential('a'), credential('b'), credential('c')]
    expect(chooseRotating(creds, 0, none, 1000)?.credential.uid).toBe('a')
    expect(chooseRotating(creds, 1, none, 1000)?.credential.uid).toBe('b')
    expect(chooseRotating(creds, 2, none, 1000)?.credential.uid).toBe('c')
  })

  it('skips an account measured at zero while another has credit', () => {
    const creds = [credential('dead'), credential('funded')]
    const credits = new Map([['dead', 0], ['funded', 250]])
    for (const cursor of [0, 1, 2, 3]) {
      expect(chooseRotating(creds, cursor, none, 1000, credits)?.credential.uid).toBe('funded')
    }
  })

  it('treats an unmeasured account as usable', () => {
    // `unknown` must not read as zero: a pool where only one account has been
    // polled would otherwise collapse to that one account.
    const creds = [credential('known'), credential('unmeasured')]
    const credits = new Map([['known', 0]])
    const picks = [0, 1].map((cursor) => chooseRotating(creds, cursor, none, 1000, credits)?.credential.uid)
    expect(picks).toEqual(['unmeasured', 'unmeasured'])
  })

  it('falls back to the whole ready set when every ready account is empty', () => {
    // Serving a spent account is still better than reporting "not signed in":
    // the upstream answer names the real problem, and the caller can top up.
    const creds = [credential('a'), credential('b')]
    const credits = new Map([['a', 0], ['b', 0]])
    expect(chooseRotating(creds, 0, none, 1000, credits)?.credential.uid).toBe('a')
    expect(chooseRotating(creds, 1, none, 1000, credits)?.credential.uid).toBe('b')
  })

  it('keeps the ring order among funded accounts', () => {
    const creds = [credential('a'), credential('b'), credential('c'), credential('d')]
    const credits = new Map([['b', 0], ['d', 0]])
    const order = [0, 1, 2, 3].map((cursor) => chooseRotating(creds, cursor, none, 1000, credits)?.credential.uid)
    expect(order).toEqual(['a', 'c', 'a', 'c'])
  })

  it('does not resurrect a cooled account just because it has credit', () => {
    const creds = [credential('rich'), credential('poor')]
    const credits = new Map([['rich', 999], ['poor', 5]])
    const cooldown = new Map([['rich', 5000]])
    expect(chooseRotating(creds, 0, cooldown, 1000, credits)?.credential.uid).toBe('poor')
  })
})
