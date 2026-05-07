import { describe, expect, it, vi } from 'vitest'

const listTaskRunsMock = vi.hoisted(() => vi.fn())
const listRunRecordsMock = vi.hoisted(() => vi.fn())

vi.mock('$lib/server/core/app-db', () => ({
	getAppHandle: () => ({ listTaskRuns: listTaskRunsMock }),
}))

vi.mock('$lib/server/observability/run-history', () => ({
	listRunRecords: listRunRecordsMock,
}))

describe('/api/runs', () => {
	it('lists app-level task runs plus chat runs without old task-history duplicates', async () => {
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
				id: 'old-task-history',
				kind: 'task',
				title: 'Old task history',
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
			{ id: 'task-run', kind: 'task', refId: 'daily-research', status: 'done' },
			{ id: 'chat-run', kind: 'chat', refId: 'session-1', status: 'done' },
		])
	})
})
