import { describe, expect, it } from 'vitest'
import { normalizeEpochTimestampMs } from './time'

describe('normalizeEpochTimestampMs', () => {
	it('keeps epoch millisecond timestamps as the canonical representation', () => {
		expect(normalizeEpochTimestampMs(1714464000000, 'eligibleAt')).toBe(1714464000000)
		expect(normalizeEpochTimestampMs(1714464000000.9, 'eligibleAt')).toBe(1714464000000)
	})

	it('converts epoch second timestamps to milliseconds', () => {
		expect(normalizeEpochTimestampMs(1714464000, 'eligibleAt')).toBe(1714464000000)
		expect(normalizeEpochTimestampMs(1714464000.9, 'eligibleAt')).toBe(1714464000000)
	})

	it('rejects timestamps outside the seconds-or-milliseconds ranges', () => {
		expect(() => normalizeEpochTimestampMs(999_999_999, 'eligibleAt')).toThrow(
			'eligibleAt must be an epoch timestamp in seconds or milliseconds',
		)
		expect(() => normalizeEpochTimestampMs(100_000_000_000_000, 'eligibleAt')).toThrow(
			'eligibleAt must be an epoch timestamp in seconds or milliseconds',
		)
	})

	it('rejects non-finite values', () => {
		expect(() => normalizeEpochTimestampMs(Number.NaN, 'eligibleAt')).toThrow(
			'eligibleAt must be a finite epoch timestamp',
		)
		expect(() => normalizeEpochTimestampMs(Infinity, 'eligibleAt')).toThrow(
			'eligibleAt must be a finite epoch timestamp',
		)
	})
})
