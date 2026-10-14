import { describe, expect, it } from "vitest"
import { playbookContentHash } from "./hash"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const playbook: PlaybookDefinition = {
	id: "daily-research",
	name: "Daily Research",
	enabled: true,
	schedule: null,
	steps: [
		{
			id: "summarize",
			type: "prompt",
			config: { prompt: "Summarize this." },
		},
	],
}

describe("playbookContentHash", () => {
	it("tracks literal-input semantics while preserving hashes for omitted and empty declarations", () => {
		expect(playbookContentHash({ ...playbook, verbatimInputs: [] })).toBe(playbookContentHash(playbook))
		expect(playbookContentHash({ ...playbook, verbatimInputs: ["prompt"] })).not.toBe(playbookContentHash(playbook))
		expect(playbookContentHash({ ...playbook, verbatimInputs: ["entities", "prompt"] })).toBe(
			playbookContentHash({ ...playbook, verbatimInputs: ["prompt", "entities", "prompt"] }),
		)
	})
	it("invalidates folder checkpoints after orchestrator, helper, or prompt edits while ignoring runtime checkpoints", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-playbook-hash-"))
		try {
			const definition = { ...playbook, playbookDir: dir }
			writeFileSync(join(dir, "playbook.js"), "await prompt('select.md')")
			writeFileSync(join(dir, "select.md"), "Pick tags")
			writeFileSync(join(dir, "files.mjs"), "console.log('tags')")
			const original = playbookContentHash(definition)
			writeFileSync(join(dir, "playbook.json"), '{"name":"Display metadata"}')
			expect(playbookContentHash(definition)).toBe(original)
			mkdirSync(join(dir, ".work"))
			writeFileSync(join(dir, ".work", "checkpoint.js"), "runtime state")
			expect(playbookContentHash(definition)).toBe(original)
			for (const file of ["playbook.js", "files.mjs", "select.md"]) {
				const previous = playbookContentHash(definition)
				writeFileSync(join(dir, file), `Changed ${file}`)
				expect(playbookContentHash(definition)).not.toBe(previous)
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
	it("changes for caller execution but preserves the existing global default hash", () => {
		expect(playbookContentHash({ ...playbook, runAs: "caller" })).not.toBe(playbookContentHash(playbook))
		expect(playbookContentHash({ ...playbook, runAs: "global" })).toBe(playbookContentHash(playbook))
	})
	it("is stable for identical normalized playbook definitions", () => {
		expect(playbookContentHash(playbook)).toBe(playbookContentHash({ ...playbook, steps: [...playbook.steps] }))
		expect(playbookContentHash(playbook)).toMatch(/^sha256:[a-f0-9]{64}$/)
	})

	it("changes when playbook behavior changes", () => {
		expect(playbookContentHash(playbook)).not.toBe(
			playbookContentHash({
				...playbook,
				steps: [
					{
						id: "summarize",
						type: "prompt",
						config: { prompt: "Summarize this differently." },
					},
				],
			}),
		)
	})

	it("changes when the playbook cwd changes", () => {
		expect(playbookContentHash(playbook)).not.toBe(
			playbookContentHash({
				...playbook,
				cwd: "@/playbooks/other",
			}),
		)
	})

	it("does not change for scheduling or display metadata edits", () => {
		expect(playbookContentHash(playbook)).toBe(
			playbookContentHash({
				...playbook,
				name: "Renamed",
				description: "Different description",
				enabled: false,
				schedule: "0 9 * * *",
				schedulePolicy: { staleAfterSeconds: 3600, runWhen: "idle", priority: 5 },
			}),
		)
	})
})
