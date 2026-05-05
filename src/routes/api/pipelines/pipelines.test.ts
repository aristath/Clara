import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

function tempAssistantDir() {
	const dir = mkdtempSync(join(tmpdir(), 'assistant-pipeline-api-'))
	tempDirs.push(dir)
	return dir
}

async function loadPipelineRoutes(assistantDir = tempAssistantDir()) {
	vi.resetModules()
	vi.doMock('$lib/server/user-context', () => ({ ASSISTANT_DIR: assistantDir }))
	vi.doMock('$lib/server/scheduler', () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		syncScheduler: vi.fn(async () => {}),
	}))
	return {
		assistantDir,
		pipelinesRoute: await import('./+server'),
		pipelineRoute: await import('./[id]/+server'),
	}
}

function jsonRequest(url: string, body: unknown, method = 'POST') {
	return new Request(url, {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
}

function invalidJsonEvent() {
	return {
		request: new Request('http://test/api/pipelines', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{',
		}),
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock('$lib/server/user-context')
	vi.doUnmock('$lib/server/scheduler')
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('/api/pipelines', () => {
	it('rejects malformed JSON on create', async () => {
		const { pipelinesRoute } = await loadPipelineRoutes()

		await expect(pipelinesRoute.POST(invalidJsonEvent() as Parameters<typeof pipelinesRoute.POST>[0])).rejects.toMatchObject({ status: 400 })
	})

	it('creates, updates, and deletes user pipeline JSON files', async () => {
		const { assistantDir, pipelinesRoute, pipelineRoute } = await loadPipelineRoutes()

		const createdResponse = await pipelinesRoute.POST({
			request: jsonRequest('http://test/api/pipelines', { name: 'JSON Pipeline' }),
		} as Parameters<typeof pipelinesRoute.POST>[0])
		expect(createdResponse.status).toBe(201)
		const created = await createdResponse.json()
		expect(created).toMatchObject({ id: 'json-pipeline', name: 'JSON Pipeline' })
		const pipelineFile = join(assistantDir, 'pipelines', 'json-pipeline.json')
		expect(existsSync(pipelineFile)).toBe(true)

		const updatedResponse = await pipelineRoute.PUT({
			params: { id: 'json-pipeline' },
			request: jsonRequest('http://test/api/pipelines/json-pipeline', {
				name: 'JSON Pipeline',
				enabled: false,
				schedule: null,
				steps: [{ id: 'run', task: 'update-wiki-index' }],
			}, 'PUT'),
		} as Parameters<typeof pipelineRoute.PUT>[0])
		expect(updatedResponse.status).toBe(200)
		expect(JSON.parse(readFileSync(pipelineFile, 'utf8'))).toMatchObject({
			id: 'json-pipeline',
			steps: [{ id: 'run', task: 'update-wiki-index' }],
		})

		const deleteResponse = await pipelineRoute.DELETE({
			params: { id: 'json-pipeline' },
		} as Parameters<typeof pipelineRoute.DELETE>[0])
		expect(deleteResponse.status).toBe(200)
		expect(existsSync(pipelineFile)).toBe(false)
	})
})
