import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

/**
 * Route-level tests that try to break the file/meta endpoints: malformed bodies,
 * traversal through the path segment, exact scheduler-sync gating, validation
 * failures that must not mutate the override, and non-folder tasks.
 */

const tempDirs: string[] = []
const syncScheduler = vi.fn(() => Promise.resolve())

function tempClaraDir() {
	const dir = mkdtempSync(join(tmpdir(), "clara-task-files-api-"))
	tempDirs.push(dir)
	return dir
}

async function loadRoutes(claraDir = tempClaraDir()) {
	vi.resetModules()
	syncScheduler.mockClear()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		TASKS_DIR: join(claraDir, "tasks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/scheduling/scheduler", () => ({
		ensureSchedulerStarted: vi.fn(() => Promise.resolve()),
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

function body(data: unknown, method = "PUT") {
	return new Request("http://test/api/tasks/soul-update/files", {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(data),
	})
}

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
const overridePath = (claraDir: string, ...p: string[]) => join(claraDir, "tasks", ID, ...p)

describe("reads", () => {
	it("lists files and reads dotted/protected names through a single path segment", async () => {
		const { filesRoute, fileRoute } = await loadRoutes()
		const files = (await filesRoute.GET(ev({ id: ID })).json()) as { name: string; protected?: boolean }[]
		expect(files[0].name).toBe("task.json")
		expect(files.find((f) => f.name === "task.js")?.protected).toBe(true)

		const md = (await fileRoute.GET(ev({ id: ID, file: "draft-soul.md" })).json()) as { language: string }
		expect(md.language).toBe("markdown")
		const json = (await fileRoute.GET(ev({ id: ID, file: "task.json" })).json()) as { content: string }
		expect(JSON.parse(json.content)).toMatchObject({ name: "Soul Update" })
	})

	it("404s a missing file and 400s a traversal attempt through the segment", async () => {
		const { fileRoute } = await loadRoutes()
		expect(() => fileRoute.GET(ev({ id: ID, file: "ghost.sh" }))).toThrow(expect.objectContaining({ status: 404 }))
		expect(() => fileRoute.GET(ev({ id: ID, file: "../../package.json" }))).toThrow(
			expect.objectContaining({ status: 400 }),
		)
	})
})

describe("writes and scheduler-sync gating", () => {
	it("writes a step file and does NOT re-sync the scheduler", async () => {
		const { claraDir, fileRoute } = await loadRoutes()
		const res = await fileRoute.PUT(ev({ id: ID, file: "summarize.md" }, body({ content: "new\n" })))
		expect(res.status).toBe(200)
		expect(readFileSync(overridePath(claraDir, "summarize.md"), "utf8")).toBe("new\n")
		// Copy-on-write pulled the rest of the folder along.
		expect(existsSync(overridePath(claraDir, "task.js"))).toBe(true)
		expect(syncScheduler).not.toHaveBeenCalled()
	})

	it("re-syncs the scheduler ONLY for task.json and /meta, never for step files/create/delete", async () => {
		const { fileRoute, filesRoute, metaRoute } = await loadRoutes()

		await fileRoute.PUT(
			ev(
				{ id: ID, file: "task.json" },
				body({ content: JSON.stringify({ name: "Soul Update", enabled: false, schedule: "0 5 * * *" }) }),
			),
		)
		expect(syncScheduler).toHaveBeenCalledTimes(1)

		await metaRoute.PUT(ev({ id: ID }, body({ enabled: true })))
		expect(syncScheduler).toHaveBeenCalledTimes(2)

		await filesRoute.POST(ev({ id: ID }, body({ name: "x.sh", content: "" }, "POST")))
		fileRoute.DELETE(ev({ id: ID, file: "x.sh" }))
		await fileRoute.PUT(ev({ id: ID, file: "summarize.md" }, body({ content: "z\n" })))
		expect(syncScheduler).toHaveBeenCalledTimes(2) // unchanged
	})

	it("rejects a non-string content body", async () => {
		const { fileRoute } = await loadRoutes()
		await expect(fileRoute.PUT(ev({ id: ID, file: "summarize.md" }, body({ content: 42 })))).rejects.toMatchObject({
			status: 400,
		})
	})

	it("a rejected task.json write neither mutates the override nor syncs the scheduler", async () => {
		const { claraDir, fileRoute } = await loadRoutes()
		await expect(
			fileRoute.PUT(ev({ id: ID, file: "task.json" }, body({ content: "{ broken" }))),
		).rejects.toMatchObject({ status: 400 })
		expect(existsSync(join(claraDir, "tasks", ID))).toBe(false)
		expect(syncScheduler).not.toHaveBeenCalled()
	})
})

describe("create", () => {
	it("creates a file, 409s on collision, 400s on a bad name", async () => {
		const { claraDir, filesRoute } = await loadRoutes()
		const res = await filesRoute.POST(ev({ id: ID }, body({ name: "extra.sh", content: "echo hi\n" }, "POST")))
		expect(res.status).toBe(201)
		expect(readFileSync(overridePath(claraDir, "extra.sh"), "utf8")).toBe("echo hi\n")

		await expect(
			filesRoute.POST(ev({ id: ID }, body({ name: "summarize.md", content: "x" }, "POST"))),
		).rejects.toMatchObject({ status: 409 })
		await expect(
			filesRoute.POST(ev({ id: ID }, body({ name: "../escape.sh", content: "x" }, "POST"))),
		).rejects.toMatchObject({ status: 400 })
		await expect(
			filesRoute.POST(ev({ id: ID }, body({ name: "   ", content: "x" }, "POST"))),
		).rejects.toMatchObject({ status: 400 })
	})
})

describe("delete", () => {
	it("deletes a step file, 409s on protected (any case), 404s on missing", async () => {
		const { claraDir, fileRoute } = await loadRoutes()
		expect(fileRoute.DELETE(ev({ id: ID, file: "summarize.md" })).status).toBe(200)
		expect(existsSync(overridePath(claraDir, "summarize.md"))).toBe(false)

		expect(() => fileRoute.DELETE(ev({ id: ID, file: "task.js" }))).toThrow(
			expect.objectContaining({ status: 409 }),
		)
		expect(() => fileRoute.DELETE(ev({ id: ID, file: "task.JS" }))).toThrow(
			expect.objectContaining({ status: 409 }),
		)
		expect(() => fileRoute.DELETE(ev({ id: ID, file: "ghost.sh" }))).toThrow(
			expect.objectContaining({ status: 404 }),
		)
	})
})

describe("meta", () => {
	it("merges a patch, strips taskDir, exposes format, and re-syncs", async () => {
		const { claraDir, metaRoute } = await loadRoutes()
		const saved = (await metaRoute
			.PUT(ev({ id: ID }, body({ enabled: false, schedule: "30 4 * * *", tags: ["CORE", "SOUL"] })))
			.then((r) => r.json())) as { taskDir?: unknown }
		expect(saved).toMatchObject({ id: ID, enabled: false, schedule: "30 4 * * *", format: "folder" })
		expect(saved.taskDir).toBeUndefined()
		expect(syncScheduler).toHaveBeenCalledTimes(1)
		const meta = JSON.parse(readFileSync(overridePath(claraDir, "task.json"), "utf8")) as {
			tags: string[]
			description: string
		}
		expect(meta.tags).toEqual(["CORE", "SOUL"])
		expect(meta.description).toContain("chat reactions") // untouched key preserved
	})
})

describe("non-folder (markdown) tasks are rejected everywhere", () => {
	it("404s files/file/meta routes for a markdown task", async () => {
		const { tasksRoute, filesRoute, fileRoute, metaRoute } = await loadRoutes()
		await tasksRoute.POST(ev({}, body({ name: "Plain MD" }, "POST")))
		expect(() => filesRoute.GET(ev({ id: "plain-md" }))).toThrow(expect.objectContaining({ status: 404 }))
		expect(() => fileRoute.GET(ev({ id: "plain-md", file: "whatever.sh" }))).toThrow(
			expect.objectContaining({ status: 404 }),
		)
		await expect(metaRoute.PUT(ev({ id: "plain-md" }, body({ enabled: true })))).rejects.toMatchObject({
			status: 404,
		})
	})
})
