import { describe, expect, it, vi } from 'vitest'

const listTaskRunsMock = vi.hoisted(() => vi.fn())
const listRunRecordsMock = vi.hoisted(() => vi.fn())

vi.mock('$lib/server/app-db', () => ({
	getAppHandle: () => ({ listTaskRuns: listTaskRunsMock }),
}))

vi.mock('$lib/server/run-history', () => ({
	listRunRecords: listRunRecordsMock,
}))

describe('/api/runs', () => {
	it('lists app-level task runs plus chat runs without old pipeline-history duplicates', async () => {
		listTaskRunsMock.mockReturnValue([{
			id: 'task-run',
			taskId: 'daily-research',
			title: 'Daily research',
			status: 'succeeded',
			currentStepId: null,
			error: null,
			createdAt: 1000,
			updatedAt: 3000,
		}])
		listRunRecordsMock.mockReturnValue([
			{
				id: 'old-pipeline-history',
				kind: 'pipeline',
				title: 'Old pipeline history',
				refId: 'daily-research',
				status: 'done',
				summary: null,
				error: null,
				createdAt: 1000,
				updatedAt: 4000,
			},
			{
				id: 'chat-run',
				kind: 'chat',
				title: 'Chat',
				refId: 'session-1',
				status: 'done',
				summary: null,
				error: null,
				createdAt: 1000,
				updatedAt: 2000,
			},
		])
		const route = await import('./+server')

		const response = route.GET({
			url: new URL('http://test/api/runs?limit=50'),
		} as Parameters<typeof route.GET>[0])

		await expect(response.json()).resolves.toMatchObject([
			{ id: 'task-run', kind: 'pipeline', refId: 'daily-research', status: 'done' },
			{ id: 'chat-run', kind: 'chat', refId: 'session-1', status: 'done' },
		])
	})
})
