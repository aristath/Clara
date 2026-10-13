import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	deletePlaybook,
	getPlaybook,
	getPlaybookEntry,
	getPlaybookMarkdown,
	lintPlaybook,
	listPlaybooks,
	savePlaybook,
	savePlaybookMarkdown,
} from "./definitions"
import { writePlaybookMarkdownFile } from "./markdown"
import type { PlaybookDefinition } from "$lib/types/playbook"

const tempDirs: string[] = []

function coreFixture() {
	const root = mkdtempSync(join(tmpdir(), "clara-playbooks-"))
	tempDirs.push(root)
	const corePlaybookDir = join(root, "playbooks")
	const userPlaybookDir = join(root, "user-playbooks")
	mkdirSync(corePlaybookDir)
	mkdirSync(userPlaybookDir)
	return { corePlaybookDir, userPlaybookDir }
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

function playbook(overrides: Partial<PlaybookDefinition> = {}): PlaybookDefinition {
	return {
		id: "securities-research",
		name: "Securities research",
		enabled: false,
		schedule: null,
		steps: [{ id: "one", type: "prompt", config: { prompt: "Research this." } }],
		...overrides,
	}
}

describe("playbook definition storage guards", () => {
	it("rejects enabled playbooks with dependency cycles", () => {
		const options = coreFixture()

		expect(() =>
			savePlaybook(
				playbook({
					enabled: true,
					steps: [
						{ id: "one", type: "prompt", config: { prompt: "one" }, dependsOn: ["two"] },
						{ id: "two", type: "prompt", config: { prompt: "two" }, dependsOn: ["one"] },
					],
				}),
				options,
			),
		).toThrow(/cycle/)
	})

	it("loads core and user playbook definitions from files", () => {
		const options = coreFixture()
		writePlaybookMarkdownFile(options.corePlaybookDir, {
			id: "core-playbook",
			name: "Core playbook",
			enabled: true,
			schedule: null,
			schedulePolicy: { staleAfterSeconds: 3600 },
			steps: [{ id: "run", type: "prompt", config: { prompt: "Run core behavior." } }],
		})
		savePlaybook(playbook(), options)

		expect(listPlaybooks(options).map((item) => item.id)).toEqual(["core-playbook", "securities-research"])
		expect(lintPlaybook("core-playbook", options)).toMatchObject({ ok: true })
	})

	it("isolates malformed playbook files from valid playbook loading", () => {
		const options = coreFixture()
		writePlaybookMarkdownFile(options.corePlaybookDir, {
			id: "core-playbook",
			name: "Core playbook",
			enabled: true,
			schedule: null,
			steps: [{ id: "run", type: "prompt", config: { prompt: "Run core behavior." } }],
		})
		savePlaybook(playbook(), options)
		writeFileSync(join(options.userPlaybookDir, "broken.md"), "not frontmatter\n", "utf8")

		expect(listPlaybooks(options).map((item) => item.id)).toEqual(["core-playbook", "securities-research"])
		expect(getPlaybook("broken", options)).toBeNull()
		expect(getPlaybookEntry("broken", options)).toMatchObject({
			id: "broken",
			name: "broken",
			invalid: true,
			source: "user",
		})
		const lint = lintPlaybook("broken", options)
		expect(lint?.ok).toBe(false)
		expect(lint?.errors[0]).toMatch(/must start with frontmatter/)
	})

	it("keeps checked-in core playbook Markdown lint-clean", () => {
		for (const playbook of listPlaybooks()) {
			expect(lintPlaybook(playbook.id), playbook.id).toMatchObject({ ok: true, errors: [] })
		}
	})

	it("saves edits to core playbooks as user playbook overrides", () => {
		const options = coreFixture()
		writePlaybookMarkdownFile(options.corePlaybookDir, {
			id: "core-playbook",
			name: "Core playbook",
			enabled: false,
			schedule: null,
			steps: [{ id: "run", type: "prompt", config: { prompt: "Run core behavior." } }],
		})

		const saved = savePlaybook({ ...playbook({ id: "core-playbook" }), name: "Edited core playbook" }, options)
		expect(saved).toMatchObject({ id: "core-playbook", name: "Edited core playbook" })
		expect(readFileSync(join(options.userPlaybookDir, "core-playbook.md"), "utf8")).toContain(
			'name: "Edited core playbook"',
		)
		expect(getPlaybook("core-playbook", options)).toMatchObject({
			id: "core-playbook",
			name: "Edited core playbook",
		})
		expect(listPlaybooks(options).find((item) => item.id === "core-playbook")).toMatchObject({
			name: "Edited core playbook",
		})
	})

	it("reads user playbook Markdown before core Markdown when both exist", () => {
		const options = coreFixture()
		writePlaybookMarkdownFile(options.corePlaybookDir, {
			id: "core-playbook",
			name: "Core playbook",
			enabled: false,
			schedule: null,
			steps: [{ id: "run", type: "prompt", config: { prompt: "Run core behavior." } }],
		})

		savePlaybookMarkdown(
			"core-playbook",
			`---
name: "Local core playbook"
enabled: false
schedule: "17 */8 * * *"
---

--- step
id: "run"
type: "prompt"
---

Local overlay behavior.
`,
			options,
		)

		expect(getPlaybookMarkdown("core-playbook", options)).toContain('name: "Local core playbook"')
		expect(getPlaybook("core-playbook", options)).toMatchObject({
			id: "core-playbook",
			name: "Local core playbook",
			schedule: "17 */8 * * *",
		})
	})

	it("deletes only local playbook overrides for core playbooks", () => {
		const options = coreFixture()
		writePlaybookMarkdownFile(options.corePlaybookDir, {
			id: "core-playbook",
			name: "Core playbook",
			enabled: false,
			schedule: null,
			steps: [{ id: "run", type: "prompt", config: { prompt: "Run core behavior." } }],
		})

		savePlaybook({ ...playbook({ id: "core-playbook" }), name: "Edited core playbook" }, options)
		expect(deletePlaybook("core-playbook", options)).toBe(true)
		expect(existsSync(join(options.userPlaybookDir, "core-playbook.md"))).toBe(false)
		expect(getPlaybook("core-playbook", options)).toMatchObject({ id: "core-playbook", name: "Core playbook" })
		expect(() => deletePlaybook("core-playbook", options)).toThrow(/core/)
	})
})
