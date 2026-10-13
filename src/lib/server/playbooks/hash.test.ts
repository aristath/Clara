import { describe, expect, it } from "vitest"
import { legacyPlaybookContentHash, playbookContentHash } from "./hash"
import type { PlaybookDefinition } from "$lib/types/playbook"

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

it("matches a pre-rename definition hash but still detects real step edits", () => {
	const previous: PlaybookDefinition = {
		...playbook,
		cwd: "@/tasks/artifacts/{{task-id}}",
		steps: [{ id: "orchestrator", type: "orchestrator", file: "task.js" }],
	}
	const current: PlaybookDefinition = {
		...playbook,
		cwd: "@/playbooks/artifacts/{{playbook-id}}",
		steps: [{ id: "orchestrator", type: "orchestrator", file: "playbook.js" }],
	}
	expect(legacyPlaybookContentHash(current)).toBe(playbookContentHash(previous))
	expect(
		legacyPlaybookContentHash({
			...current,
			steps: [{ id: "different", type: "orchestrator", file: "playbook.js" }],
		}),
	).not.toBe(playbookContentHash(previous))
})
