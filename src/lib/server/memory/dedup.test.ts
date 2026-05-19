import { describe, expect, it, vi } from 'vitest'
import type { MemorySearchMatch, MemoryStore } from './store'
import {
	dedupStoreMemoryRecord,
	deriveMemoryDedupQuery,
	findDeterministicMemoryDuplicate,
	formatMemoryDedupCandidates,
	normalizeMemoryContent,
} from './dedup'

function record(overrides: Partial<MemorySearchMatch>): MemorySearchMatch {
	return {
		id: 'record',
		content: '',
		relevance: null,
		similarity: null,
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

describe('Memory deterministic dedup helpers', () => {
	it('normalizes away leading dates and punctuation', () => {
		expect(normalizeMemoryContent('2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.')).toBe(
			'example us analyst guidance example company target lowered',
		)
	})

	it('keeps non-Latin memory text during normalization', () => {
		expect(normalizeMemoryContent('2026-05-01 | ΕΤΕ.AT | Θέμα | Η τράπεζα αύξησε τα κέρδη.')).toBe(
			'ετε at θέμα η τράπεζα αύξησε τα κέρδη',
		)
	})

	it('derives a compact query from pipe-delimited memory text', () => {
		expect(deriveMemoryDedupQuery('2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered after delivery guidance changed')).toBe(
			'EXAMPLE.US Analyst Guidance Example Company target lowered after delivery guidance changed',
		)
	})

	it('detects exact normalized duplicates', () => {
		const match = findDeterministicMemoryDuplicate('2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.', [
			{
				id: 'existing',
				content: '2026-05-02 | EXAMPLE.US | Analyst Guidance | Example Company target lowered!',
				relevance: 0.7,
				similarity: 0.7,
				primary_sector: 'semantic',
			},
		])

		expect(match).toMatchObject({ id: 'existing', reason: 'exact normalized content match' })
	})

	it('detects exact normalized duplicates in non-Latin text', () => {
		const match = findDeterministicMemoryDuplicate('2026-05-01 | ΕΤΕ.AT | Θέμα | Η τράπεζα αύξησε τα κέρδη.', [
			{
				id: 'existing',
				content: '2026-05-02 | ΕΤΕ.AT | Θέμα | Η τράπεζα αύξησε τα κέρδη!',
				relevance: 0.7,
				similarity: null,
				primary_sector: 'semantic',
			},
		])

		expect(match).toMatchObject({ id: 'existing', reason: 'exact normalized content match' })
	})

	it('stores when matches are only loosely related', () => {
		const match = findDeterministicMemoryDuplicate('2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.', [
			{
				id: 'other',
				content: '2026-05-01 | EXAMPLE.US | Production | Example Company opened a new assembly line.',
				relevance: 0.91,
				similarity: null,
				primary_sector: 'semantic',
			},
		])

		expect(match).toBeNull()
	})

	it('uses explicit similarity for semantic duplicates', () => {
		const match = findDeterministicMemoryDuplicate('2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.', [
			{
				id: 'similar',
				content: 'Example Company analyst guidance was lowered after delivery guidance changed.',
				relevance: 12.5,
				similarity: 0.97,
				primary_sector: 'semantic',
			},
		])

		expect(match).toMatchObject({ id: 'similar' })
		expect(match?.reason).toContain('similarity=0.970')
	})

	it('truncates candidates only for reporting', () => {
		const [candidate] = formatMemoryDedupCandidates([
			record({
				id: 'long',
				content: `2026-05-01 | EXAMPLE.US | ${'durable memory detail '.repeat(80)}`,
				relevance: 0.8,
				similarity: 0.8,
				primary_sector: 'semantic',
			}),
		])

		expect(candidate.content.length).toBeLessThanOrEqual(603)
	})

	it('stores instead of reinforcing high relevance matches without explicit similarity', async () => {
		const storeMemory = vi.fn(async () => ({ id: 'new-memory' }))
		const reinforce = vi.fn(async () => {})
		const store: MemoryStore = {
			backend: 'test-memory',
			stats: vi.fn(async () => ({ totalMemories: 1, recentMemories: 0, source: 'test' })),
			list: vi.fn(async () => ({ items: [], total: 0, source: 'test' })),
			search: vi.fn(async () => []),
			searchSimilar: vi.fn(async () => [
				record({
					id: 'related',
					content: '2026-05-01 | EXAMPLE.US | Production | Example Company opened a new assembly line.',
					relevance: 0.91,
					similarity: null,
				}),
			]),
			store: storeMemory,
			update: vi.fn(async () => null),
			get: vi.fn(async () => null),
			reinforce,
			delete: vi.fn(async () => {}),
			diagnostics: vi.fn(() => ({ backend: 'test-memory' })),
		}

		const result = await dedupStoreMemoryRecord(store, '2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.')

		expect(result.action).toBe('stored')
		expect(reinforce).not.toHaveBeenCalled()
		expect(storeMemory).toHaveBeenCalledWith({
			content: '2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.',
			tags: undefined,
			metadata: undefined,
		})
	})

	it('uses the memory backend duplicate threshold for semantic deduplication', async () => {
		const storeMemory = vi.fn(async () => ({ id: 'new-memory' }))
		const reinforce = vi.fn(async () => {})
		const searchSimilar = vi.fn(async () => [
			record({
				id: 'near-miss',
				content: 'Example Company analyst guidance was lowered after delivery guidance changed.',
				relevance: 0.95,
				similarity: 0.95,
			}),
		])
		const store: MemoryStore = {
			backend: 'test-memory',
			stats: vi.fn(async () => ({ totalMemories: 1, recentMemories: 0, source: 'test' })),
			list: vi.fn(async () => ({ items: [], total: 0, source: 'test' })),
			search: vi.fn(async () => []),
			searchSimilar,
			store: storeMemory,
			update: vi.fn(async () => null),
			get: vi.fn(async () => null),
			reinforce,
			delete: vi.fn(async () => {}),
			diagnostics: vi.fn(() => ({ backend: 'test-memory', duplicateThreshold: 0.96 })),
		}

		const result = await dedupStoreMemoryRecord(store, '2026-05-01 | EXAMPLE.US | Analyst Guidance | Example Company target lowered.')

		expect(searchSimilar).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ minSimilarity: 0.96 }))
		expect(result.action).toBe('stored')
		expect(reinforce).not.toHaveBeenCalled()
		expect(storeMemory).toHaveBeenCalled()
	})

	it('scopes duplicate searches to stable memory metadata when present', async () => {
		const storeMemory = vi.fn(async () => ({ id: 'new-memory' }))
		const searchSimilar = vi.fn(async () => [])
		const store: MemoryStore = {
			backend: 'test-memory',
			stats: vi.fn(async () => ({ totalMemories: 1, recentMemories: 0, source: 'test' })),
			list: vi.fn(async () => ({ items: [], total: 0, source: 'test' })),
			search: vi.fn(async () => []),
			searchSimilar,
			store: storeMemory,
			update: vi.fn(async () => null),
			get: vi.fn(async () => null),
			reinforce: vi.fn(async () => {}),
			delete: vi.fn(async () => {}),
			diagnostics: vi.fn(() => ({ backend: 'test-memory', duplicateThreshold: 0.96 })),
		}

		await dedupStoreMemoryRecord(store, 'Samsung faces opposing structural forces.', {
			metadata: {
				domain: 'securities',
				symbol: 'SMSN.EU',
				kind: 'thesis',
				primary_sector: 'securities',
			},
		})

		expect(searchSimilar).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
			filters: {
				domain: 'securities',
				symbol: 'SMSN.EU',
			},
		}))
		expect(storeMemory).toHaveBeenCalledWith({
			content: 'Samsung faces opposing structural forces.',
			tags: undefined,
			metadata: {
				domain: 'securities',
				symbol: 'SMSN.EU',
				kind: 'thesis',
				primary_sector: 'securities',
			},
		})
	})

	it('uses explicit dedup filters when provided', async () => {
		const storeMemory = vi.fn(async () => ({ id: 'new-memory' }))
		const searchSimilar = vi.fn(async () => [])
		const store: MemoryStore = {
			backend: 'test-memory',
			stats: vi.fn(async () => ({ totalMemories: 1, recentMemories: 0, source: 'test' })),
			list: vi.fn(async () => ({ items: [], total: 0, source: 'test' })),
			search: vi.fn(async () => []),
			searchSimilar,
			store: storeMemory,
			update: vi.fn(async () => null),
			get: vi.fn(async () => null),
			reinforce: vi.fn(async () => {}),
			delete: vi.fn(async () => {}),
			diagnostics: vi.fn(() => ({ backend: 'test-memory', duplicateThreshold: 0.96 })),
		}

		await dedupStoreMemoryRecord(store, 'Samsung synthesized research summary.', {
			metadata: {
				domain: 'securities',
				symbol: 'SMSN.EU',
				kind: 'research-summary',
				primary_sector: 'securities',
			},
			dedupFilters: {
				domain: 'securities',
				symbol: 'SMSN.EU',
				kind: 'research-summary',
			},
		})

		expect(searchSimilar).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
			filters: {
				domain: 'securities',
				symbol: 'SMSN.EU',
				kind: 'research-summary',
			},
		}))
	})
})
