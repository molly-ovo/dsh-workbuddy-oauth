/**
 * Reset-instant parsing tests.
 *
 * A spent free daily window answers 429 with `{"data":{"resetAt":…}}`. The value
 * is the one fact that makes the wait avoidable, so mis-reading it is worse than
 * not reading it: a seconds value read as milliseconds parks the account for a
 * minute (back into rotation, still dead), and a malformed value read as a real
 * instant parks it for years.
 */

import { describe, expect, it } from 'vitest'
import { dailyWindowResetAtMs } from '../src/upstream.ts'

describe('dailyWindowResetAtMs', () => {
  it('reads a seconds value and converts to milliseconds', () => {
    expect(dailyWindowResetAtMs('{"data":{"resetAt":1796400000}}')).toBe(1_796_400_000_000)
  })

  it('accepts a value that is already in milliseconds', () => {
    expect(dailyWindowResetAtMs('{"data":{"resetAt":1796400000000}}')).toBe(1_796_400_000_000)
  })

  it('tolerates whitespace around the colon', () => {
    expect(dailyWindowResetAtMs('{"resetAt" : 1796400000}')).toBe(1_796_400_000_000)
  })

  it('returns undefined when no reset instant is named', () => {
    expect(dailyWindowResetAtMs('{"error":{"data":{"code":14018}}}')).toBeUndefined()
    expect(dailyWindowResetAtMs('not json at all')).toBeUndefined()
    expect(dailyWindowResetAtMs('')).toBeUndefined()
  })

  it('rejects a value that cannot be an instant', () => {
    // Zero, negative, and too-short numbers are not instants; falling back to
    // the generic park is the safe reading.
    expect(dailyWindowResetAtMs('{"resetAt":0}')).toBeUndefined()
    expect(dailyWindowResetAtMs('{"resetAt":-1796400000}')).toBeUndefined()
    expect(dailyWindowResetAtMs('{"resetAt":12345}')).toBeUndefined()
  })
})
