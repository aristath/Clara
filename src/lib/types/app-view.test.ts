import { describe, expect, it } from 'vitest'

import { APP_VIEWS, normalizeAppView } from './app-view'

describe('app view helpers', () => {
	it('accepts every declared app view', () => {
		for (const view of APP_VIEWS) {
			expect(normalizeAppView(view)).toBe(view)
		}
	})

	it('falls back to chat for missing or unknown values', () => {
		expect(normalizeAppView(null)).toBe('chat')
		expect(normalizeAppView('pipeline')).toBe('chat')
	})
})
