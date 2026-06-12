import { describe, expect, it } from "vitest"
import { AVATAR_TRIGGER_OPTIONS, avatarRulesFrom } from "./rules"

describe("avatar expression rules", () => {
	it("normalizes the unified intensity range", () => {
		const [rule] = avatarRulesFrom([
			{
				id: "thinking",
				name: "  Thinking ramps  ",
				eventType: "llm.request.started",
				filter: { channel: "content", errorOnly: "no" },
				expression: "thinking",
				rangeMin: 0.9,
				rangeMax: 0.2,
				finalRangeMin: 2,
				finalRangeMax: 0.6,
				rampTimeSeconds: -20,
				restore: "idle",
				holdSeconds: 4,
				priority: 2.8,
				updatedAt: 99.9,
			},
		])

		expect(rule).toMatchObject({
			id: "thinking",
			enabled: true,
			name: "Thinking ramps",
			eventType: "llm.request.started",
			filter: { channel: "content" },
			expression: "thinking",
			rangeMin: 0.2,
			rangeMax: 0.9,
			finalRangeMin: 0.6,
			finalRangeMax: 1,
			rampTimeSeconds: 0,
			restore: "idle",
			holdSeconds: 4,
			priority: 2,
			updatedAt: 99,
		})
	})

	it("falls back to deterministic defaults for malformed rules", () => {
		const [rule] = avatarRulesFrom([{ filter: { toolName: " read_url " } }])

		expect(rule).toMatchObject({
			id: "rule-1",
			enabled: true,
			name: "Clara starts thinking",
			eventType: "llm.request.started",
			filter: { toolName: "read_url" },
			expression: "thinking",
			rangeMin: 0.4,
			rangeMax: 0.4,
			finalRangeMin: 0.4,
			finalRangeMax: 0.4,
			rampTimeSeconds: 0,
			restore: "previous",
			holdSeconds: 0,
			priority: 0,
		})
	})

	it("preserves negative-one as the indefinite hold sentinel", () => {
		const [indefinite, malformed] = avatarRulesFrom([{ holdSeconds: -1 }, { holdSeconds: -2 }])

		expect(indefinite.holdSeconds).toBe(-1)
		expect(malformed.holdSeconds).toBe(0)
	})

	it("maps the task failure option to task.finished errors", () => {
		expect(AVATAR_TRIGGER_OPTIONS).toContainEqual(
			expect.objectContaining({
				eventType: "task.finished",
				label: "Task fails",
				defaultFilter: { errorOnly: true },
			}),
		)
	})
})
