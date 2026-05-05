import { describe, expect, it } from 'vitest'
import { POST } from './+server'

function invalidJsonEvent() {
	return {
		request: new Request('http://test/api/pipelines', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{',
		}),
	} as Parameters<typeof POST>[0]
}

describe('/api/pipelines', () => {
	it('rejects malformed JSON on create', async () => {
		await expect(POST(invalidJsonEvent())).rejects.toMatchObject({ status: 400 })
	})
})
