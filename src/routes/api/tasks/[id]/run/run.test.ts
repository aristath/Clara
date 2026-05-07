import { describe, expect, it, vi, afterEach } from 'vitest'

async function loadRoute() {
	vi.resetModules()
	const createTaskRun = vi.fn()
	vi.doMock('$lib/server/tasks/scheduler', () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		wakeScheduler: vi.fn(),
	}))
	vi.doMock('$lib/server/tasks/definitions', () => ({
		getTask: vi.fn(() => ({
			id: 'daily-research',
			name: 'Daily Research',
			enabled: true,
			schedule: null,
			steps: [],
		})),
		lintTask: vi.fn(() => ({ ok: true, errors: [], warnings: [] })),
	}))
	vi.doMock('$lib/server/settings', () => ({
		loadSettings: vi.fn(async () => ({ defaultModel: 'test-model' })),
	}))
	vi.doMock('$lib/server/observability/run-history', () => ({
		createRunRecord: vi.fn(),
	}))
	vi.doMock('$lib/server/tasks/logs', () => ({
		startRunLog: vi.fn(() => ({
			runId: 'run',
			runDir: '/tmp/run',
			log: vi.fn(),
			stepLogPath: vi.fn(),
			flush: vi.fn(async () => {}),
			finish: vi.fn(async () => {}),
		})),
	}))
	vi.doMock('$lib/server/tasks/runner', () => ({
		pumpRun: vi.fn(async () => 'done'),
	}))
	vi.doMock('$lib/server/app-db', () => ({
		getAppHandle: () => ({ createTaskRun }),
	}))
	const guard = await import('$lib/server/tasks/run-guard')
	const route = await import('./+server')
	return { route, guard, createTaskRun }
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock('$lib/server/tasks/scheduler')
	vi.doUnmock('$lib/server/tasks/definitions')
	vi.doUnmock('$lib/server/settings')
	vi.doUnmock('$lib/server/observability/run-history')
	vi.doUnmock('$lib/server/tasks/logs')
	vi.doUnmock('$lib/server/tasks/runner')
	vi.doUnmock('$lib/server/app-db')
})

describe('/api/tasks/[id]/run', () => {
	it('creates an app-level durable task run for a manual run', async () => {
		const { route, createTaskRun } = await loadRoute()

		const response = await route.POST({
			params: { id: 'daily-research' },
			locals: { userId: 'user-1' },
			request: new Request('http://test/api/tasks/daily-research/run', {
				method: 'POST',
				body: JSON.stringify({ inputs: { symbol: 'EXAMPLE.US' } }),
				headers: { 'content-type': 'application/json' },
			}),
		} as Parameters<typeof route.POST>[0])
		await response.text()

		expect(createTaskRun).toHaveBeenCalledWith(expect.objectContaining({
			id: expect.any(String),
			taskId: 'daily-research',
			mode: 'manual',
			triggeringUserId: 'user-1',
			runAsUserId: 'user-1',
			title: 'Daily Research',
			inputs: { symbol: 'EXAMPLE.US' },
		}))
	})

	it('rejects a manual run when the same task is already active', async () => {
		const { route, guard } = await loadRoute()
		const release = guard.acquireTaskRun('daily-research', {
			source: 'scheduled',
			runId: 'scheduled-work',
			title: 'Daily Research',
		})

		try {
			await expect(route.POST({
				params: { id: 'daily-research' },
				request: new Request('http://test/api/tasks/daily-research/run', {
					method: 'POST',
					body: '{}',
					headers: { 'content-type': 'application/json' },
				}),
			} as Parameters<typeof route.POST>[0])).rejects.toMatchObject({
				status: 409,
				body: { message: expect.stringContaining('already running') },
			})
		} finally {
			release()
		}
	})
})
