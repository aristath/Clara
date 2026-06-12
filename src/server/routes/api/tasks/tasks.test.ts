import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const tempDirs: string[] = []

function tempClaraDir() {
	const dir = mkdtempSync(join(tmpdir(), "clara-task-api-"))
	tempDirs.push(dir)
	return dir
}

async function loadTaskRoutes(claraDir = tempClaraDir()) {
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		TASKS_DIR: join(claraDir, "tasks"),
	}))
	vi.doMock("$lib/server/scheduling/scheduler", () => ({
		ensureSchedulerStarted: vi.fn(() => Promise.resolve()),
		syncScheduler: vi.fn(() => Promise.resolve()),
	}))
	return {
		claraDir,
		tasksRoute: await import("./route"),
		taskRoute: await import("./[id]/route"),
	}
}

function jsonRequest(url: string, body: unknown, method = "POST") {
	return new Request(url, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

function invalidJsonEvent() {
	return {
		request: new Request("http://test/api/tasks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{",
		}),
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/scheduling/scheduler")
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("/api/tasks", () => {
	it("rejects malformed JSON on create", async () => {
		const { tasksRoute } = await loadTaskRoutes()

		await expect(
			tasksRoute.POST(invalidJsonEvent() as unknown as Parameters<typeof tasksRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })
	})

	it("creates, updates, and deletes user task Markdown files", async () => {
		const { claraDir, tasksRoute, taskRoute } = await loadTaskRoutes()

		const createdResponse = await tasksRoute.POST({
			request: jsonRequest("http://test/api/tasks", { name: "Markdown Task" }),
		} as unknown as Parameters<typeof tasksRoute.POST>[0])
		expect(createdResponse.status).toBe(201)
		const created = (await createdResponse.json()) as { markdown: string }
		expect(created).toMatchObject({ id: "markdown-task", name: "Markdown Task" })
		expect(created.markdown).toContain('name: "Markdown Task"')
		const taskFile = join(claraDir, "tasks", "markdown-task.md")
		expect(existsSync(taskFile)).toBe(true)

		const updatedResponse = await taskRoute.PUT({
			params: { id: "markdown-task" },
			request: jsonRequest(
				"http://test/api/tasks/markdown-task",
				{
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
printf "ok\n"
\`\`\`
`,
				},
				"PUT",
			),
		} as unknown as Parameters<typeof taskRoute.PUT>[0])
		expect(updatedResponse.status).toBe(200)
		expect(readFileSync(taskFile, "utf8")).toContain('type: "shell"')

		const deleteResponse = await taskRoute.DELETE({
			params: { id: "markdown-task" },
		} as unknown as Parameters<typeof taskRoute.DELETE>[0])
		expect(deleteResponse.status).toBe(200)
		expect(existsSync(taskFile)).toBe(false)
	})

	it("keeps malformed task files editable without crashing the task API", async () => {
		const { claraDir, tasksRoute, taskRoute } = await loadTaskRoutes()
		const tasksDir = join(claraDir, "tasks")
		const brokenFile = join(tasksDir, "broken.md")
		mkdirSync(tasksDir, { recursive: true })
		writeFileSync(brokenFile, "not frontmatter\n", "utf8")

		const listResponse = tasksRoute.GET()
		const rows = (await listResponse.json()) as unknown[]
		expect(rows).toContainEqual(
			expect.objectContaining({
				id: "broken",
				name: "broken",
				invalid: true,
				error: expect.stringMatching(/must start with frontmatter/) as unknown as string,
			}),
		)

		const getResponse = taskRoute.GET({
			params: { id: "broken" },
		} as unknown as Parameters<typeof taskRoute.GET>[0])
		const broken = (await getResponse.json()) as Record<string, unknown>
		expect(broken).toMatchObject({
			id: "broken",
			invalid: true,
			markdown: "not frontmatter\n",
		})

		const fixedResponse = await taskRoute.PUT({
			params: { id: "broken" },
			request: jsonRequest(
				"http://test/api/tasks/broken",
				{
					markdown: `---
name: "Recovered"
enabled: false
schedule: null
---
`,
				},
				"PUT",
			),
		} as unknown as Parameters<typeof taskRoute.PUT>[0])
		const fixed = (await fixedResponse.json()) as Record<string, unknown>
		expect(fixed).toMatchObject({ id: "broken", name: "Recovered" })
		expect(readFileSync(brokenFile, "utf8")).toContain('name: "Recovered"')
	})

	it("saves edits to core tasks as user task overrides", async () => {
		const { taskRoute } = await loadTaskRoutes()

		// Core tasks are now folder-based; verify the API returns folder-based task content
		const getResponse = taskRoute.GET({
			params: { id: "soul-update" },
		} as unknown as Parameters<typeof taskRoute.GET>[0])
		const coreTask = (await getResponse.json()) as { markdown: string }
		expect(coreTask).toMatchObject({ id: "soul-update" })
		// Folder-based tasks return task.js content as markdown
		expect(coreTask.markdown).toContain("Soul Update")
	})

	it("saves edits to folder-based tasks as orchestrator overrides, preserving metadata", async () => {
		const { claraDir, taskRoute } = await loadTaskRoutes()

		const editedScript = '// edited orchestrator\nconsole.log("edited");\n'
		const updatedResponse = await taskRoute.PUT({
			params: { id: "soul-update" },
			request: jsonRequest("http://test/api/tasks/soul-update", { markdown: editedScript }, "PUT"),
		} as unknown as Parameters<typeof taskRoute.PUT>[0])
		expect(updatedResponse.status).toBe(200)
		const saved = (await updatedResponse.json()) as { schedule: string }
		// Metadata (name/schedule) is preserved from the core task.json, not reset to defaults.
		expect(saved).toMatchObject({ id: "soul-update", name: "Soul Update" })
		expect(saved.schedule).toBe("0 3 * * *")

		// The override is written as a folder (task.js + preserved task.json), not a markdown file.
		const overrideJs = join(claraDir, "tasks", "soul-update", "task.js")
		const overrideJson = join(claraDir, "tasks", "soul-update", "task.json")
		expect(existsSync(overrideJs)).toBe(true)
		expect(readFileSync(overrideJs, "utf8")).toContain("edited orchestrator")
		expect(existsSync(overrideJson)).toBe(true)
		expect(JSON.parse(readFileSync(overrideJson, "utf8"))).toMatchObject({ name: "Soul Update" })
	})
})
