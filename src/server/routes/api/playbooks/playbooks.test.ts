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

	it("creates, updates, and deletes user playbook Markdown files", async () => {
		const { claraDir, playbooksRoute, playbookRoute } = await loadPlaybookRoutes()

		const createdResponse = await playbooksRoute.POST({
			request: jsonRequest("http://test/api/playbooks", { name: "Markdown Playbook" }),
		} as unknown as Parameters<typeof playbooksRoute.POST>[0])
		expect(createdResponse.status).toBe(201)
		const created = (await createdResponse.json()) as { markdown: string }
		expect(created).toMatchObject({ id: "markdown-playbook", name: "Markdown Playbook" })
		expect(created.markdown).toContain('name: "Markdown Playbook"')
		const playbookFile = join(claraDir, "playbooks", "markdown-playbook.md")
		expect(existsSync(playbookFile)).toBe(true)

		const updatedResponse = await playbookRoute.PUT({
			params: { id: "markdown-playbook" },
			request: jsonRequest(
				"http://test/api/playbooks/markdown-playbook",
				{
					markdown: `---
name: "Markdown Playbook"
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
		} as unknown as Parameters<typeof playbookRoute.PUT>[0])
		expect(updatedResponse.status).toBe(200)
		expect(readFileSync(playbookFile, "utf8")).toContain('type: "shell"')

		const deleteResponse = playbookRoute.DELETE({
			params: { id: "markdown-playbook" },
		} as unknown as Parameters<typeof playbookRoute.DELETE>[0])
		expect(deleteResponse.status).toBe(200)
		expect(existsSync(playbookFile)).toBe(false)
	})

	it("keeps malformed playbook files editable without crashing the playbook API", async () => {
		const { claraDir, playbooksRoute, playbookRoute } = await loadPlaybookRoutes()
		const playbooksDir = join(claraDir, "playbooks")
		const brokenFile = join(playbooksDir, "broken.md")
		mkdirSync(playbooksDir, { recursive: true })
		writeFileSync(brokenFile, "not frontmatter\n", "utf8")

		const listResponse = playbooksRoute.GET()
		const rows = (await listResponse.json()) as unknown[]
		expect(rows).toContainEqual(
			expect.objectContaining({
				id: "broken",
				name: "broken",
				invalid: true,
				error: expect.stringMatching(/must start with frontmatter/) as unknown as string,
			}),
		)

		const getResponse = playbookRoute.GET({
			params: { id: "broken" },
		} as unknown as Parameters<typeof playbookRoute.GET>[0])
		const broken = (await getResponse.json()) as Record<string, unknown>
		expect(broken).toMatchObject({
			id: "broken",
			invalid: true,
			markdown: "not frontmatter\n",
		})

		const fixedResponse = await playbookRoute.PUT({
			params: { id: "broken" },
			request: jsonRequest(
				"http://test/api/playbooks/broken",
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
		} as unknown as Parameters<typeof playbookRoute.PUT>[0])
		const fixed = (await fixedResponse.json()) as Record<string, unknown>
		expect(fixed).toMatchObject({ id: "broken", name: "Recovered" })
		expect(readFileSync(brokenFile, "utf8")).toContain('name: "Recovered"')
	})
})
