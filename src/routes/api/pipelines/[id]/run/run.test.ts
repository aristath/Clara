import { describe, expect, it, vi, afterEach } from 'vitest'

async function loadRoute() {
	vi.resetModules()
	const createTaskRun = vi.fn()
	vi.doMock('$lib/server/scheduler', () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		wakeScheduler: vi.fn(),
	}))
	vi.doMock('$lib/server/task-pipelines', () => ({
		getPipeline: vi.fn(() => ({
			id: 'daily-research',
			name: 'Daily Research',
			enabled: true,
			schedule: null,
			steps: [],
		})),
		lintPipeline: vi.fn(() => ({ ok: true, errors: [], warnings: [] })),
		listTasks: vi.fn(() => []),
	}))
	vi.doMock('$lib/server/settings', () => ({
		loadSettings: vi.fn(async () => ({ defaultModel: 'test-model' })),
	}))
	vi.doMock('$lib/server/run-history', () => ({
		createRunRecord: vi.fn(),
	}))
	vi.doMock('$lib/server/run-log', () => ({
		startRunLog: vi.fn(() => ({
			runId: 'run',
			runDir: '/tmp/run',
			log: vi.fn(),
			stepLogPath: vi.fn(),
			flush: vi.fn(async () => {}),
			finish: vi.fn(async () => {}),
		})),
	}))
	vi.doMock('$lib/server/run-pump', () => ({
		pumpRun: vi.fn(async () => 'done'),
	}))
	vi.doMock('$lib/server/app-db', () => ({
		getAppHandle: () => ({ createTaskRun }),
	}))
	const guard = await import('$lib/server/pipeline-run-guard')
	const route = await import('./+server')
	return { route, guard, createTaskRun }
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock('$lib/server/scheduler')
	vi.doUnmock('$lib/server/task-pipelines')
	vi.doUnmock('$lib/server/settings')
	vi.doUnmock('$lib/server/run-history')
	vi.doUnmock('$lib/server/run-log')
	vi.doUnmock('$lib/server/run-pump')
	vi.doUnmock('$lib/server/app-db')
})

describe('/api/pipelines/[id]/run', () => {
	it('creates an app-level durable task run for a manual run', async () => {
		const { route, createTaskRun } = await loadRoute()

		const response = await route.POST({
			params: { id: 'daily-research' },
			locals: { userId: 'user-1' },
			request: new Request('http://test/api/pipelines/daily-research/run', {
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

	it('rejects a manual run when the same pipeline is already active', async () => {
		const { route, guard } = await loadRoute()
		const release = guard.acquirePipelineRun('daily-research', {
			source: 'scheduled',
			runId: 'scheduled-work',
			title: 'Daily Research',
		})

		try {
			await expect(route.POST({
				params: { id: 'daily-research' },
				request: new Request('http://test/api/pipelines/daily-research/run', {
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
