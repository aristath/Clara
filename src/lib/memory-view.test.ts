import { describe, expect, it } from 'vitest'

import {
	jsonPreview,
	memoryPercent,
	memoryScore,
	shortMemoryId,
} from './memory-view'

describe('memory view helpers', () => {
	it('formats small display values predictably', () => {
		expect(memoryPercent(null)).toBe('?')
		expect(memoryPercent(0.876)).toBe('88%')
		expect(memoryScore(0.912)).toBe('91%')
		expect(shortMemoryId('abc123456789')).toBe('abc12345')
		expect(jsonPreview('')).toBe('none')
		expect(jsonPreview({ domain: 'life' })).toBe('{\n  "domain": "life"\n}')
	})
})
