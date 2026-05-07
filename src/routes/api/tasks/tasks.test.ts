import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

function tempAssistantDir() {
	const dir = mkdtempSync(join(tmpdir(), 'assistant-task-api-'))
	tempDirs.push(dir)
	return dir
}

async function loadTaskRoutes(assistantDir = tempAssistantDir()) {
	vi.resetModules()
	vi.doMock('$lib/server/core/paths', () => ({ ASSISTANT_DIR: assistantDir }))
	vi.doMock('$lib/server/scheduling/scheduler', () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		syncScheduler: vi.fn(async () => {}),
	}))
	return {
		assistantDir,
		tasksRoute: await import('./+server'),
		taskRoute: await import('./[id]/+server'),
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
		request: new Request('http://test/api/tasks', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{',
		}),
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock('$lib/server/core/paths')
	vi.doUnmock('$lib/server/scheduling/scheduler')
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('/api/tasks', () => {
	it('rejects malformed JSON on create', async () => {
		const { tasksRoute } = await loadTaskRoutes()

		await expect(tasksRoute.POST(invalidJsonEvent() as Parameters<typeof tasksRoute.POST>[0])).rejects.toMatchObject({ status: 400 })
	})

	it('creates, updates, and deletes user task Markdown files', async () => {
		const { assistantDir, tasksRoute, taskRoute } = await loadTaskRoutes()

		const createdResponse = await tasksRoute.POST({
			request: jsonRequest('http://test/api/tasks', { name: 'Markdown Task' }),
		} as Parameters<typeof tasksRoute.POST>[0])
		expect(createdResponse.status).toBe(201)
		const created = await createdResponse.json()
		expect(created).toMatchObject({ id: 'markdown-task', name: 'Markdown Task' })
		expect(created.markdown).toContain('name: "Markdown Task"')
		const taskFile = join(assistantDir, 'tasks', 'markdown-task.md')
		expect(existsSync(taskFile)).toBe(true)

		const updatedResponse = await taskRoute.PUT({
			params: { id: 'markdown-task' },
			request: jsonRequest('http://test/api/tasks/markdown-task', {
				markdown: `---
name: "Markdown Task"
enabled: false
schedule: null
---

--- step
id: "run"
type: "shell"
---

\`\`\`bash
qmd update
\`\`\`
`,
			}, 'PUT'),
		} as Parameters<typeof taskRoute.PUT>[0])
		expect(updatedResponse.status).toBe(200)
		expect(readFileSync(taskFile, 'utf8')).toContain('type: "shell"')

		const deleteResponse = await taskRoute.DELETE({
			params: { id: 'markdown-task' },
		} as Parameters<typeof taskRoute.DELETE>[0])
		expect(deleteResponse.status).toBe(200)
		expect(existsSync(taskFile)).toBe(false)
	})
})
