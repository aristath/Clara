import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const tempDirs: string[] = []

function tempClaraDir() {
	const dir = mkdtempSync(join(tmpdir(), "clara-playbook-api-"))
	tempDirs.push(dir)
	return dir
}

async function loadPlaybookRoutes(claraDir = tempClaraDir()) {
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		PLAYBOOKS_DIR: join(claraDir, "playbooks"),
	}))
	vi.doMock("$lib/server/playbooks/queue-worker", () => ({
		ensurePlaybookQueueStarted: vi.fn(() => Promise.resolve()),
	}))
	return {
		claraDir,
		playbooksRoute: await import("./route"),
		playbookRoute: await import("./[id]/route"),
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
		request: new Request("http://test/api/playbooks", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{",
		}),
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("/api/playbooks", () => {
	it("rejects malformed JSON on create", async () => {
		const { playbooksRoute } = await loadPlaybookRoutes()

		await expect(
			playbooksRoute.POST(invalidJsonEvent() as unknown as Parameters<typeof playbooksRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })
	})

	it("creates a folder, edits files and metadata, then deletes the user playbook", async () => {
		const { claraDir, playbooksRoute, playbookRoute } = await loadPlaybookRoutes()
		const fileRoute = await import("./[id]/files/[file]/route")
		const metaRoute = await import("./[id]/meta/route")
		const createdResponse = await playbooksRoute.POST({
			request: jsonRequest("http://test/api/playbooks", { name: "Folder Playbook" }),
		} as unknown as Parameters<typeof playbooksRoute.POST>[0])
		expect(createdResponse.status).toBe(201)
		const created = (await createdResponse.json()) as Record<string, unknown>
		expect(created).toMatchObject({ id: "folder-playbook", name: "Folder Playbook", format: "folder" })
		expect(created).not.toHaveProperty("markdown")
		const folder = join(claraDir, "playbooks", "folder-playbook")
		expect(existsSync(join(folder, "playbook.js"))).toBe(true)
		const params = { id: "folder-playbook", file: "playbook.js" }
		const updated = await fileRoute.PUT({
			params,
			request: jsonRequest(
				"http://test/api/playbooks/folder-playbook/files/playbook.js",
				{ content: "console.log('hello')\n" },
				"PUT",
			),
		} as unknown as Parameters<typeof fileRoute.PUT>[0])
		expect(updated.status).toBe(200)
		expect(readFileSync(join(folder, "playbook.js"), "utf8")).toBe("console.log('hello')\n")
		const saved = await metaRoute.PUT({
			params,
			request: jsonRequest(
				"http://test/api/playbooks/folder-playbook/meta",
				{ name: "Renamed", enabled: true },
				"PUT",
			),
		} as unknown as Parameters<typeof metaRoute.PUT>[0])
		expect(await saved.json()).toMatchObject({ name: "Renamed", enabled: true })
		expect(
			await playbookRoute.GET({ params } as unknown as Parameters<typeof playbookRoute.GET>[0]).json(),
		).not.toHaveProperty("playbookDir")
		expect(playbookRoute.DELETE({ params } as unknown as Parameters<typeof playbookRoute.DELETE>[0]).status).toBe(
			200,
		)
		expect(existsSync(folder)).toBe(false)
	})
	it("keeps a broken folder visible and repairs it through its JSON file", async () => {
		const { claraDir, playbooksRoute, playbookRoute } = await loadPlaybookRoutes()
		const dir = join(claraDir, "playbooks", "broken")
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, "playbook.js"), "// repairable\n")
		writeFileSync(join(dir, "playbook.json"), '{"runAs":"invalid"}')
		const rows = (await playbooksRoute.GET().json()) as unknown[]
		expect(rows).toContainEqual(expect.objectContaining({ id: "broken", invalid: true, format: "folder" }))
		const fileRoute = await import("./[id]/files/[file]/route")
		const params = { id: "broken", file: "playbook.json" }
		await fileRoute.PUT({
			params,
			request: jsonRequest(
				"http://test/api/playbooks/broken/files/playbook.json",
				{ content: '{"name":"Repaired"}' },
				"PUT",
			),
		} as unknown as Parameters<typeof fileRoute.PUT>[0])
		expect(
			await playbookRoute.GET({ params } as unknown as Parameters<typeof playbookRoute.GET>[0]).json(),
		).toMatchObject({ id: "broken", name: "Repaired" })
	})
})
