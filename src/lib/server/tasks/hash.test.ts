import { describe, expect, it } from "vitest"
import { taskContentHash } from "./hash"
import type { TaskDefinition } from "$lib/types/task"

const task: TaskDefinition = {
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

describe("taskContentHash", () => {
	it("is stable for identical normalized task definitions", () => {
		expect(taskContentHash(task)).toBe(taskContentHash({ ...task, steps: [...task.steps] }))
		expect(taskContentHash(task)).toMatch(/^sha256:[a-f0-9]{64}$/)
	})

	it("changes when task behavior changes", () => {
		expect(taskContentHash(task)).not.toBe(
			taskContentHash({
				...task,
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

	it("changes when the task cwd changes", () => {
		expect(taskContentHash(task)).not.toBe(
			taskContentHash({
				...task,
				cwd: "@/tasks/other",
			}),
		)
	})

	it("does not change for scheduling or display metadata edits", () => {
		expect(taskContentHash(task)).toBe(
			taskContentHash({
				...task,
				name: "Renamed",
				description: "Different description",
				enabled: false,
				schedule: "0 9 * * *",
				schedulePolicy: { staleAfterSeconds: 3600, runWhen: "idle", priority: 5 },
			}),
		)
	})
})
