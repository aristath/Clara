import { describe, expect, it, vi, afterEach } from 'vitest'

async function loadRoute() {
	vi.resetModules()
	const createTaskRun = vi.fn()
	const runWithUserContext = vi.fn((_userId: string, fn: () => unknown) => fn())
	vi.doMock('$lib/server/scheduling/scheduler', () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		wakeScheduler: vi.fn(),
	}))
	vi.doMock('$lib/server/core/users', () => ({
		DEFAULT_USER_ID: 'user-1',
		runWithUserContext,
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
	vi.doMock('$lib/server/core/settings', () => ({
		loadSettings: vi.fn(async () => ({ defaultModel: 'test-model' })),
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
	vi.doMock('$lib/server/core/app-db', () => ({
		getAppHandle: () => ({ createTaskRun }),
	}))
	const guard = await import('$lib/server/scheduling/run-guard')
	const route = await import('./+server')
	return { route, guard, createTaskRun, runWithUserContext }
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock('$lib/server/scheduling/scheduler')
	vi.doUnmock('$lib/server/core/users')
	vi.doUnmock('$lib/server/tasks/definitions')
	vi.doUnmock('$lib/server/core/settings')
	vi.doUnmock('$lib/server/tasks/logs')
	vi.doUnmock('$lib/server/tasks/runner')
	vi.doUnmock('$lib/server/core/app-db')
})

describe('/api/tasks/[id]/run', () => {
	it('creates an app-level durable task run for a manual run', async () => {
		const { route, createTaskRun, runWithUserContext } = await loadRoute()

		const response = await route.POST({
			params: { id: 'daily-research' },
			locals: { userId: 'user-2' },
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
			taskHash: expect.stringMatching(/^sha256:/),
			mode: 'manual',
			triggeringUserId: 'user-2',
			runAsUserId: 'user-2',
			title: 'Daily Research',
			inputs: { symbol: 'EXAMPLE.US' },
		}))
		expect(runWithUserContext).toHaveBeenCalledWith('user-2', expect.any(Function))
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

	it('stops an active scheduled task even when no manual live stream exists', async () => {
		const { route, guard } = await loadRoute()
		const abort = new AbortController()
		const release = guard.acquireTaskRun('daily-research', {
			source: 'scheduled',
			runId: 'scheduled-work',
			title: 'Daily Research',
			abort,
		})

		try {
			const response = route.DELETE({
				params: { id: 'daily-research' },
			} as Parameters<typeof route.DELETE>[0])

			expect(response.status).toBe(204)
			expect(abort.signal.aborted).toBe(true)
		} finally {
			release()
		}
	})
})
