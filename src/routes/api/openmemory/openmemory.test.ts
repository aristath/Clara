import { describe, expect, it, vi } from 'vitest'

const loadSettingsMock = vi.hoisted(() => vi.fn(async () => ({ model: 'test' })))
const storeOpenMemoryRecordMock = vi.hoisted(() => vi.fn())
const dedupStoreOpenMemoryRecordMock = vi.hoisted(() => vi.fn())

vi.mock('$lib/server/settings', () => ({ loadSettings: loadSettingsMock }))
vi.mock('$lib/server/openmemory', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/openmemory')>()),
	storeOpenMemoryRecord: storeOpenMemoryRecordMock,
}))
vi.mock('$lib/server/openmemory-dedup', () => ({
	dedupStoreOpenMemoryRecord: dedupStoreOpenMemoryRecordMock,
}))

function postRequest(body: unknown) {
	return new Request('http://test', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
}

describe('OpenMemory API routes', () => {
	it('stores memories through the app API', async () => {
		storeOpenMemoryRecordMock.mockResolvedValueOnce({ id: 'stored-id' })
		const route = await import('./memories/+server')

		const response = await route.POST({
			request: postRequest({ memory: '2026-05-01 | EXAMPLE.US | thesis | durable claim' }),
		} as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ id: 'stored-id' })
		expect(storeOpenMemoryRecordMock).toHaveBeenCalledWith({ model: 'test' }, {
			content: '2026-05-01 | EXAMPLE.US | thesis | durable claim',
			tags: undefined,
			metadata: undefined,
			userId: undefined,
		})
	})

	it('deduplicates and stores memories through the fast route', async () => {
		dedupStoreOpenMemoryRecordMock.mockResolvedValueOnce({
			action: 'stored',
			status: 'stored',
			query: 'EXAMPLE.US thesis durable claim',
			candidateCount: 0,
			reason: 'No high-confidence duplicate found.',
			candidates: [],
		})
		const route = await import('./dedup-store/+server')

		const response = await route.POST({
			request: postRequest({ memory: '2026-05-01 | EXAMPLE.US | thesis | durable claim' }),
		} as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ action: 'stored', status: 'stored' })
		expect(dedupStoreOpenMemoryRecordMock).toHaveBeenCalledWith({ model: 'test' }, '2026-05-01 | EXAMPLE.US | thesis | durable claim', {
			tags: undefined,
			metadata: undefined,
			userId: undefined,
			limit: undefined,
			boost: undefined,
		})
	})
})
