import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const tempDirs: string[] = []
const syncScheduler = vi.fn(async () => {})

function tempClaraDir() {
	const dir = mkdtempSync(join(tmpdir(), "clara-task-files-api-"))
	tempDirs.push(dir)
	return dir
}

async function loadFileRoutes(claraDir = tempClaraDir()) {
	vi.resetModules()
	syncScheduler.mockClear()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		TASKS_DIR: join(claraDir, "tasks"),
	}))
	vi.doMock("$lib/server/scheduling/scheduler", () => ({
		ensureSchedulerStarted: vi.fn(async () => {}),
		syncScheduler,
	}))
	return {
		claraDir,
		filesRoute: await import("./[id]/files/route"),
		fileRoute: await import("./[id]/files/[file]/route"),
		metaRoute: await import("./[id]/meta/route"),
		tasksRoute: await import("./route"),
	}
}

function jsonRequest(body: unknown, method = "PUT") {
	return new Request("http://test/api/tasks/soul-update/files", {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

// Minimal RequestEvent shims for the handlers.
function ev(params: Record<string, string>, request?: Request) {
	return { params, request } as never
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/scheduling/scheduler")
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ID = "soul-update"

describe("GET /api/tasks/[id]/files", () => {
	it("lists files for a core folder task with task.json/task.js first", async () => {
		const { filesRoute } = await loadFileRoutes()
		const res = filesRoute.GET(ev({ id: ID }))
		const files = await res.json()
		expect(files[0].name).toBe("task.json")
		expect(files[1].name).toBe("task.js")
		expect(files.find((f: { name: string }) => f.name === "task.js").protected).toBe(true)
		expect(files.some((f: { name: string }) => f.name === "draft-soul.md")).toBe(true)
	})

	it("404s for a markdown (non-folder) task", async () => {
		const { tasksRoute, filesRoute } = await loadFileRoutes()
		await tasksRoute.POST(ev({}, jsonRequest({ name: "Plain MD" }, "POST")))
		expect(() => filesRoute.GET(ev({ id: "plain-md" }))).toThrow(
			expect.objectContaining({ status: 404 }),
		)
	})
})

describe("GET /api/tasks/[id]/files/[file]", () => {
	it("reads a dotted filename and task.json via a single route segment", async () => {
		const { fileRoute } = await loadFileRoutes()
		const md = await fileRoute.GET(ev({ id: ID, file: "draft-soul.md" })).json()
		expect(md.name).toBe("draft-soul.md")
		expect(md.language).toBe("markdown")
		const json = await fileRoute.GET(ev({ id: ID, file: "task.json" })).json()
		expect(JSON.parse(json.content)).toMatchObject({ name: "Soul Update" })
	})

	it("404s for a missing file", async () => {
		const { fileRoute } = await loadFileRoutes()
		await expect(
			Promise.resolve().then(() => fileRoute.GET(ev({ id: ID, file: "ghost.sh" }))),
		).rejects.toMatchObject({ status: 404 })
	})
})

describe("PUT /api/tasks/[id]/files/[file]", () => {
	it("writes a step file WITHOUT re-syncing the scheduler", async () => {
		const { claraDir, fileRoute } = await loadFileRoutes()
		const res = await fileRoute.PUT(ev({ id: ID, file: "summarize.md" }, jsonRequest({ content: "New summary prompt\n" })))
		expect(res.status).toBe(200)
		// Copy-on-write override is created with all step files.
		expect(existsSync(join(claraDir, "tasks", ID, "task.js"))).toBe(true)
		expect(readFileSync(join(claraDir, "tasks", ID, "summarize.md"), "utf8")).toBe("New summary prompt\n")
		expect(syncScheduler).not.toHaveBeenCalled()
	})

	it("re-syncs the scheduler when task.json changes", async () => {
		const { claraDir, fileRoute } = await loadFileRoutes()
		const next = JSON.stringify({ name: "Soul Update", enabled: false, schedule: "0 5 * * *" }, null, 2)
		await fileRoute.PUT(ev({ id: ID, file: "task.json" }, jsonRequest({ content: next })))
		expect(syncScheduler).toHaveBeenCalledTimes(1)
		expect(JSON.parse(readFileSync(join(claraDir, "tasks", ID, "task.json"), "utf8")).schedule).toBe("0 5 * * *")
	})

	it("rejects invalid task.json", async () => {
		const { fileRoute } = await loadFileRoutes()
		await expect(
			fileRoute.PUT(ev({ id: ID, file: "task.json" }, jsonRequest({ content: "{ broken" }))),
		).rejects.toMatchObject({ status: 400 })
	})
})

describe("POST /api/tasks/[id]/files", () => {
	it("creates a new step file and 409s on collision", async () => {
		const { claraDir, filesRoute } = await loadFileRoutes()
		const res = await filesRoute.POST(ev({ id: ID }, jsonRequest({ name: "extra-step.sh", content: "echo hi\n" }, "POST")))
		expect(res.status).toBe(201)
		expect(readFileSync(join(claraDir, "tasks", ID, "extra-step.sh"), "utf8")).toBe("echo hi\n")
		await expect(
			filesRoute.POST(ev({ id: ID }, jsonRequest({ name: "summarize.md", content: "x" }, "POST"))),
		).rejects.toMatchObject({ status: 409 })
	})
})

describe("DELETE /api/tasks/[id]/files/[file]", () => {
	it("deletes a step file but 409s on protected files", async () => {
		const { claraDir, fileRoute } = await loadFileRoutes()
		const res = fileRoute.DELETE(ev({ id: ID, file: "summarize.md" }))
		expect(res.status).toBe(200)
		expect(existsSync(join(claraDir, "tasks", ID, "summarize.md"))).toBe(false)
		expect(() => fileRoute.DELETE(ev({ id: ID, file: "task.js" }))).toThrow(
			expect.objectContaining({ status: 409 }),
		)
	})
})

describe("PUT /api/tasks/[id]/meta", () => {
	it("merges a metadata patch and re-syncs the scheduler", async () => {
		const { claraDir, metaRoute } = await loadFileRoutes()
		const res = await metaRoute.PUT(ev({ id: ID }, jsonRequest({ enabled: false, schedule: "30 4 * * *", tags: ["CORE", "SOUL"] })))
		const saved = await res.json()
		expect(saved).toMatchObject({ id: ID, enabled: false, schedule: "30 4 * * *", format: "folder" })
		expect(saved.taskDir).toBeUndefined()
		expect(syncScheduler).toHaveBeenCalledTimes(1)
		const meta = JSON.parse(readFileSync(join(claraDir, "tasks", ID, "task.json"), "utf8"))
		expect(meta.tags).toEqual(["CORE", "SOUL"])
		// Untouched keys preserved.
		expect(meta.description).toContain("chat reactions")
	})
})
