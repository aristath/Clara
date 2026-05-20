import { describe, expect, it } from "vitest"
import { readTaskScheduleFromMarkdown, updateTaskScheduleMarkdown } from "./task-frontmatter"

const task = `---
name: "Demo"
enabled: true
schedule: "0 9 * * *"
description: "Demo task"
---

--- step
id: "hello"
type: "shell"
---

\`\`\`bash
echo hello
\`\`\`
`

describe("task frontmatter schedule helpers", () => {
	it("reads cron schedules from task markdown", () => {
		expect(readTaskScheduleFromMarkdown(task)).toEqual({
			schedule: "0 9 * * *",
		})
	})

	it("updates cron schedules without touching the body", () => {
		const updated = updateTaskScheduleMarkdown(task, {
			schedule: "15 */8 * * *",
		})

		expect(updated).toContain('schedule: "15 */8 * * *"')
		expect(updated).toContain('description: "Demo task"')
		expect(updated).toContain("echo hello")
	})

	it("switches to interval policy and removes stale cron-only keys", () => {
		const updated = updateTaskScheduleMarkdown(task, {
			schedule: null,
			schedulePolicy: {
				staleAfterSeconds: 28800,
				runWhen: "idle",
				priority: 2,
			},
		})

		expect(updated).toContain("schedule: null")
		expect(updated).toContain("staleAfterSeconds: 28800")
		expect(updated).toContain('runWhen: "idle"')
		expect(updated).toContain("priority: 2")
		expect(readTaskScheduleFromMarkdown(updated)).toEqual({
			schedule: null,
			schedulePolicy: {
				staleAfterSeconds: 28800,
				runWhen: "idle",
				priority: 2,
			},
		})
	})
})
