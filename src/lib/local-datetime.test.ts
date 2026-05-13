import { describe, expect, it } from 'vitest'
import {
	LOCAL_DATETIME_FORMAT,
	formatLocalDateTime,
	parseLocalDateTime,
	parseLocalDateTimeOrLegacyIso,
	recoverLocalDateTimeInput,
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

	it('recovers ISO-like model input with timezone semantics intact', () => {
		const recovered = recoverLocalDateTimeInput('2026-05-12T09:08:07.000Z', 'event_at')

		expect(recovered.timestamp).toBe(Date.parse('2026-05-12T09:08:07.000Z'))
		expect(recovered.warning).toMatch(/timezone offset/)
	})

	it('validates ISO-like model input without using local DST rules', () => {
		const value = '2026-03-29T03:30:00+02:00'
		const recovered = recoverLocalDateTimeInput(value, 'event_at')

		expect(recovered.timestamp).toBe(Date.parse(value))
		expect(recovered.warning).toMatch(/timezone offset/)
	})

	it('recovers malformed or missing datetimes without throwing', () => {
		const fallback = new Date(2026, 4, 12, 9, 8, 7).getTime()

		expect(recoverLocalDateTimeInput('2026-02-31', 'event_at', fallback)).toMatchObject({
			timestamp: fallback,
		})
		expect(recoverLocalDateTimeInput('2026-02-31 09:08:07', 'event_at', fallback)).toMatchObject({
			timestamp: fallback,
		})
		expect(recoverLocalDateTimeInput('2026-02-31T09:08:07.000Z', 'event_at', fallback)).toMatchObject({
			timestamp: fallback,
		})
		expect(recoverLocalDateTimeInput(undefined, 'event_at', fallback)).toMatchObject({
			timestamp: fallback,
		})
	})

	it('recovers partial model datetime inputs into local timestamps', () => {
		const fallback = new Date(2026, 4, 12, 9, 8, 7).getTime()

		expect(recoverLocalDateTimeInput('2026-05-13 08:30', 'event_at', fallback)).toMatchObject({
			timestamp: new Date(2026, 4, 13, 8, 30, 0).getTime(),
			warning: expect.stringContaining('omitted seconds'),
		})
		expect(recoverLocalDateTimeInput('2026-05-13', 'event_at', fallback)).toMatchObject({
			timestamp: new Date(2026, 4, 13, 0, 0, 0).getTime(),
			warning: expect.stringContaining('date-only'),
		})
		expect(recoverLocalDateTimeInput('18:45', 'event_at', fallback)).toMatchObject({
			timestamp: new Date(2026, 4, 12, 18, 45, 0).getTime(),
			warning: expect.stringContaining('time-only'),
		})
	})

	it('recovers numeric and unparseable inputs without dropping the action', () => {
		const fallback = new Date(2026, 4, 12, 9, 8, 7).getTime()

		expect(recoverLocalDateTimeInput(1778511600000, 'event_at', fallback)).toMatchObject({
			timestamp: 1778511600000,
			warning: expect.stringContaining('numeric'),
		})
		expect(recoverLocalDateTimeInput('sometime after lunch maybe', 'event_at', fallback)).toMatchObject({
			timestamp: fallback,
			warning: expect.stringContaining('could not be parsed'),
		})
	})
})
