import { describe, expect, it } from 'vitest'
import {
	LOCAL_DATETIME_FORMAT,
	formatLocalDateTime,
	parseLocalDateTime,
	parseLocalDateTimeOrLegacyIso,
} from './local-datetime'

describe('local datetime format', () => {
	it('formats a local timestamp as YYYY-MM-DD HH:mm:ss', () => {
		const timestamp = new Date(2026, 4, 12, 9, 8, 7).getTime()
		expect(formatLocalDateTime(timestamp)).toBe('2026-05-12 09:08:07')
	})

	it('parses the canonical local datetime format', () => {
		const expected = new Date(2026, 4, 12, 9, 8, 7).getTime()
		expect(parseLocalDateTime('2026-05-12 09:08:07', 'event_at')).toBe(expected)
	})

	it('rejects non-canonical and impossible local datetimes', () => {
		expect(() => parseLocalDateTime('2026-05-12T09:08:07.000Z', 'event_at')).toThrow(LOCAL_DATETIME_FORMAT)
		expect(() => parseLocalDateTime('2026-02-31 09:08:07', 'event_at')).toThrow('real local datetime')
	})

	it('can read legacy ISO values at compatibility boundaries', () => {
		expect(parseLocalDateTimeOrLegacyIso('2026-05-12 09:08:07', 'event_at')).toBe(
			new Date(2026, 4, 12, 9, 8, 7).getTime(),
		)
		expect(parseLocalDateTimeOrLegacyIso('2026-05-12T09:08:07.000Z', 'event_at')).toBe(
			Date.parse('2026-05-12T09:08:07.000Z'),
		)
	})
})
