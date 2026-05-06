import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDb } from './app-db'

describe('createAppDb', () => {
	it('stores global app settings as JSON', () => {
		const handle = createAppDb(':memory:')

		handle.setAppSetting('scheduler', { maxConcurrency: 1 }, 1000)

		expect(handle.getAppSetting('scheduler')).toEqual({ maxConcurrency: 1 })
		expect(handle.getAppSetting('missing')).toBeNull()
	})

	it('does not create retired definition tables', () => {
		const handle = createAppDb(':memory:')

		const tables = handle.db.prepare(`
			SELECT name FROM sqlite_master
			WHERE type = 'table' AND name IN ('task_definitions', 'pipeline_definitions')
			ORDER BY name
		`).all()

		expect(tables).toEqual([])
		expect('upsertTaskDefinition' in handle).toBe(false)
		expect('upsertPipelineDefinition' in handle).toBe(false)
	})

	it('creates the global URL cache table', () => {
		const handle = createAppDb(':memory:')

		const columns = handle.db.prepare(`PRAGMA table_info(url_cache)`).all() as Array<{ name: string; type: string }>

		expect(columns.map((column) => [column.name, column.type])).toEqual([
			['url', 'TEXT'],
			['summary', 'TEXT'],
			['content', 'TEXT'],
			['created_at', 'INTEGER'],
			['last_accessed', 'INTEGER'],
			['in_flight', 'INTEGER'],
		])
	})

	it('adds the URL cache in-flight column to an existing app database', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const path = join(dir, 'app.sqlite')
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE url_cache (
					url           TEXT PRIMARY KEY,
					summary       TEXT NOT NULL DEFAULT '',
					content       TEXT NOT NULL DEFAULT '',
					created_at    INTEGER NOT NULL,
					last_accessed INTEGER NOT NULL
				)
			`)
			db.close()

			const handle = createAppDb(path)
			const columns = handle.db.prepare(`PRAGMA table_info(url_cache)`).all() as Array<{ name: string; type: string }>

			expect(columns.map((column) => [column.name, column.type])).toContainEqual(['in_flight', 'INTEGER'])
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('upserts scheduled tasks and creates scheduler state', () => {
		const handle = createAppDb(':memory:')

		handle.upsertScheduledTask({
			id: 'daily-universe',
			pipelineId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
		}, 1000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			id: 'daily-universe',
			pipelineId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
			enabled: true,
			createdAt: 1000,
			updatedAt: 1000,
		})
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			taskId: 'daily-universe',
			status: 'idle',
			consecutiveFailures: 0,
			updatedAt: 1000,
		})

		handle.upsertScheduledTask({
			id: 'daily-universe',
			pipelineId: 'fetch-universe-v2',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 43200 },
			policy: { runWhen: 'idle' },
			enabled: false,
		}, 2000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			pipelineId: 'fetch-universe-v2',
			trigger: { type: 'stale_after', seconds: 43200 },
			enabled: false,
			createdAt: 1000,
			updatedAt: 2000,
		})
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			status: 'disabled',
			updatedAt: 2000,
		})

		handle.setScheduledTaskEnabled('daily-universe', true, 3000)
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			status: 'idle',
			updatedAt: 3000,
		})
	})

	it('updates scheduled task state with explicit null values', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'articles',
			pipelineId: 'fetch-articles',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 43200 },
			policy: { runWhen: 'idle' },
		}, 1000)

		handle.updateScheduledTaskState('articles', {
			status: 'backoff',
			nextEligibleAt: 5000,
			consecutiveFailures: 2,
			lastError: 'rate limited',
		}, 2000)
		expect(handle.getScheduledTaskState('articles')).toMatchObject({
			status: 'backoff',
			nextEligibleAt: 5000,
			consecutiveFailures: 2,
			lastError: 'rate limited',
			updatedAt: 2000,
		})

		handle.updateScheduledTaskState('articles', { nextEligibleAt: null, lastError: null }, 3000)
		expect(handle.getScheduledTaskState('articles')).toMatchObject({
			status: 'backoff',
			nextEligibleAt: null,
			consecutiveFailures: 2,
			lastError: null,
			updatedAt: 3000,
		})
	})

	it('claims only eligible queued work, preferring higher priority then older rows', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)

		handle.enqueueWorkItem({
			id: 'future',
			taskId: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'wf:EXAMPLE.US',
			priority: 100,
			eligibleAt: 9000,
		}, 1000)
		handle.enqueueWorkItem({ id: 'old-low', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', priority: 1 }, 1100)
		handle.enqueueWorkItem({ id: 'new-high', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', priority: 5 }, 1200)

		expect(handle.getActiveWorkItemForTask('task')).toMatchObject({
			id: 'future',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'wf:EXAMPLE.US',
		})
		expect(handle.getActiveWorkItemByDedupeKey('wf:EXAMPLE.US')).toMatchObject({ id: 'future' })
		expect(handle.claimNextWorkItem(2000)).toMatchObject({
			id: 'new-high',
			status: 'claimed',
			claimedAt: 2000,
		})
		expect(handle.claimNextWorkItem(2001)).toMatchObject({
			id: 'old-low',
			status: 'claimed',
			claimedAt: 2001,
		})
		expect(handle.claimNextWorkItem(2002)).toBeNull()
	})

	it('deduplicates active work items by dedupe key', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'queued_pipeline' },
			policy: { runWhen: 'idle' },
		}, 1000)

		const first = handle.enqueueWorkItem({ id: 'first', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1000)
		const duplicate = handle.enqueueWorkItem({ id: 'second', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1001)
		expect(duplicate.id).toBe(first.id)
		expect(handle.listWorkItems()).toHaveLength(1)

		handle.claimNextWorkItem(1100)
		handle.finishWorkItem('first', 'done', null, 1200)
		const next = handle.enqueueWorkItem({ id: 'second', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1300)
		expect(next.id).toBe('second')
		expect(handle.listWorkItems()).toHaveLength(2)
	})

	it('marks claimed work running and then finished', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'work', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1000)
		handle.claimNextWorkItem(1100)

		expect(handle.markWorkItemRunning('work', 1200)).toMatchObject({
			id: 'work',
			status: 'running',
			startedAt: 1200,
		})
		expect(handle.finishWorkItem('work', 'error', 'timed out', 1300)).toMatchObject({
			id: 'work',
			status: 'error',
			finishedAt: 1300,
			error: 'timed out',
		})
		expect(handle.markWorkItemRunning('work', 1400)).toBeNull()
		expect(handle.finishWorkItem('work', 'done', null, 1500)).toBeNull()
	})

	it('recovers claimed and running work left behind by a restart', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'claimed', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1000)
		handle.enqueueWorkItem({ id: 'queued', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1001)
		handle.claimNextWorkItem(1100)

		expect(handle.listRunningWorkItems()).toMatchObject([
			{ id: 'claimed', status: 'claimed' },
		])
		expect(handle.recoverInterruptedWorkItems(2000)).toEqual([{ id: 'claimed', taskId: 'task' }])
		expect(handle.listWorkItems()).toMatchObject([
			{ id: 'claimed', status: 'error', finishedAt: 2000 },
			{ id: 'queued', status: 'queued', finishedAt: null },
		])
	})
})
