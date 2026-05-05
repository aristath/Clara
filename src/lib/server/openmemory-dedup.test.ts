import { describe, expect, it } from 'vitest'
import type { OpenMemoryRecord } from './openmemory'
import {
	deriveOpenMemoryDedupQuery,
	findDeterministicOpenMemoryDuplicate,
	formatOpenMemoryDedupCandidates,
	normalizeOpenMemoryContent,
} from './openmemory-dedup'

function record(overrides: Partial<OpenMemoryRecord>): OpenMemoryRecord {
	return {
		id: 'record',
		content: '',
		primary_sector: 'semantic',
		tags: null,
		metadata: null,
		created_at: null,
		updated_at: null,
		last_seen_at: null,
		salience: null,
		decay_lambda: null,
		version: null,
		...overrides,
	}
}

describe('OpenMemory deterministic dedup helpers', () => {
	it('normalizes away leading dates and punctuation', () => {
		expect(normalizeOpenMemoryContent('2026-05-01 | AIR.EU | Analyst Guidance | Airbus target lowered.')).toBe(
			'air eu analyst guidance airbus target lowered',
		)
	})

	it('derives a compact query from pipe-delimited memory text', () => {
		expect(deriveOpenMemoryDedupQuery('2026-05-01 | AIR.EU | Analyst Guidance | Airbus target lowered after delivery guidance changed')).toBe(
			'AIR.EU Analyst Guidance Airbus target lowered after delivery guidance changed',
		)
	})

	it('detects exact normalized duplicates', () => {
		const match = findDeterministicOpenMemoryDuplicate('2026-05-01 | AIR.EU | Analyst Guidance | Airbus target lowered.', [
			{
				id: 'existing',
				content: '2026-05-02 | AIR.EU | Analyst Guidance | Airbus target lowered!',
				score: 0.7,
				primary_sector: 'semantic',
			},
		])

		expect(match).toMatchObject({ id: 'existing', reason: 'exact normalized content match' })
	})

	it('stores when matches are only loosely related', () => {
		const match = findDeterministicOpenMemoryDuplicate('2026-05-01 | AIR.EU | Analyst Guidance | Airbus target lowered.', [
			{
				id: 'other',
				content: '2026-05-01 | AIR.EU | Production | Airbus opened a new assembly line.',
				score: 0.91,
				primary_sector: 'semantic',
			},
		])

		expect(match).toBeNull()
	})

	it('truncates candidates only for reporting', () => {
		const [candidate] = formatOpenMemoryDedupCandidates([
			record({
				id: 'long',
				content: `2026-05-01 | AIR.EU | ${'durable memory detail '.repeat(80)}`,
				score: 0.8,
				primary_sector: 'semantic',
			}),
		])

		expect(candidate.content.length).toBeLessThanOrEqual(603)
	})
})
