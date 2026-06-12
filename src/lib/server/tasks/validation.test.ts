import { describe, expect, it } from "vitest"
import { lintTaskDefinition, validateTaskDefinition } from "./validation"

describe("validateTaskDefinition", () => {
	it("validates inline prompt, MAGI, shell, and tool steps", () => {
		const task = validateTaskDefinition({
			id: "inline",
			name: "Inline",
			tags: ["research", "scheduled", "  "],
			enabled: false,
			schedule: null,
			cwd: "@/tasks/artifacts/{{task-id}}",
			statePath: "@/tasks/artifacts/inline/state.json",
			steps: [
				{ id: "pick", type: "prompt", config: { prompt: "Pick one.", outputType: "json" } },
				{ id: "review", type: "magi", config: { prompt: "Review it." } },
				{
					id: "fetch",
					type: "shell",
					timeout: 30,
					resumePolicy: "idempotent",
					idempotencyKey: "fetch:daily",
					config: { command: "node scripts/fetch.mjs", cwd: "@/", outputType: "json" },
				},
				{
					id: "query",
					type: "tool",
					config: { tool: "query_memory_ids", args: { tags_all: ["CAT.3750.AS"] }, outputType: "json" },
				},
			],
		})

		expect(task.tags).toEqual(["research", "scheduled"])
		expect(task.cwd).toBe("@/tasks/artifacts/{{task-id}}")
		expect(task.statePath).toBe("@/tasks/artifacts/inline/state.json")
		expect(task.steps).toMatchObject([
			{ id: "pick", type: "prompt", config: { prompt: "Pick one.", outputType: "json" } },
			{ id: "review", type: "magi", config: { prompt: "Review it." } },
			{
				id: "fetch",
				type: "shell",
				resumePolicy: "idempotent",
				idempotencyKey: "fetch:daily",
				config: { command: "node scripts/fetch.mjs", cwd: "@/", outputType: "json" },
			},
			{
				id: "query",
				type: "tool",
				config: { tool: "query_memory_ids", args: { tags_all: ["CAT.3750.AS"] }, outputType: "json" },
			},
		])
	})

	it("rejects tool steps with non-object args", () => {
		expect(() =>
			validateTaskDefinition({
				id: "bad-tool-args",
				name: "Bad Tool Args",
				enabled: false,
				schedule: null,
				steps: [{ id: "query", type: "tool", config: { tool: "query_memory_ids", args: ["CAT.3750.AS"] } }],
			}),
		).toThrow(/config\.args must be an object/)
	})

	it("rejects unknown step resume policies", () => {
		expect(() =>
			validateTaskDefinition({
				id: "bad-resume-policy",
				name: "Bad Resume Policy",
				enabled: false,
				schedule: null,
				statePath: "@/tasks/artifacts/inline/state.json",
				steps: [{ id: "store", type: "shell", resumePolicy: "sometimes", config: { command: "echo nope" } }],
			}),
		).toThrow(/resumePolicy must be/)
	})

	it("validates lightweight control-flow steps", () => {
		const task = validateTaskDefinition({
			id: "memory-review",
			name: "Memory review",
			enabled: false,
			schedule: null,
			steps: [
				{ id: "collect", type: "prompt", config: { prompt: "Collect windows.", outputType: "json" } },
				{
					type: "loop",
					id: "review-each",
					stepId: "collect",
					parseAs: "json-array",
					concurrency: 1,
					body: [
						{ id: "extract", type: "prompt", config: { prompt: "Extract memory." } },
						{
							type: "condition",
							id: "has-memory",
							question: "Was a memory extracted?",
							yes: [{ id: "store", type: "shell", config: { command: "echo {{extract.output}}" } }],
							no: [],
						},
					],
				},
			],
		})

		expect(task.steps[1]).toMatchObject({
			type: "loop",
			id: "review-each",
			stepId: "collect",
			body: [
				{ id: "extract", type: "prompt" },
				{ type: "condition", id: "has-memory" },
			],
		})
	})

	it("rejects steps that omit type instead of treating them as external task references", () => {
		expect(() =>
			validateTaskDefinition({
				id: "old-task-ref",
				name: "Old task ref",
				enabled: false,
				schedule: null,
				steps: [{ id: "one", task: "legacy-task" }],
			}),
		).toThrow(/type must be/)
	})

	it("rejects explicit legacy task step types", () => {
		expect(() =>
			validateTaskDefinition({
				id: "old-task-ref",
				name: "Old task ref",
				enabled: false,
				schedule: null,
				steps: [{ id: "one", type: "task", task: "legacy-task" }],
			}),
		).toThrow(/steps\[0\]\.type must be/)
	})

	it("rejects present steps values that are not arrays", () => {
		expect(() =>
			validateTaskDefinition({
				id: "bad-steps",
				name: "Bad steps",
				enabled: false,
				schedule: null,
				steps: {},
			}),
		).toThrow(/steps must be an array/)

		expect(() =>
			validateTaskDefinition({
				id: "null-steps",
				name: "Null steps",
				enabled: false,
				schedule: null,
				steps: null,
			}),
		).toThrow(/steps must be an array/)
	})

	it("lints loop source references", () => {
		const task = validateTaskDefinition({
			id: "nested-missing",
			name: "Nested missing",
			enabled: false,
			schedule: null,
			steps: [
				{
					type: "loop",
					id: "review-each",
					stepId: "collect",
					parseAs: "json-array",
					body: [{ id: "extract", type: "prompt", config: { prompt: "Extract." } }],
				},
			],
		})

		const result = lintTaskDefinition(task)
		expect(result.ok).toBe(false)
		expect(result.errors).toEqual(['Loop "review-each" references missing source step "collect"'])
	})

	it("accepts file-backed loop sources without requiring a source step", () => {
		const task = validateTaskDefinition({
			id: "file-loop",
			name: "File Loop",
			enabled: false,
			schedule: null,
			steps: [
				{
					type: "loop",
					id: "review-each",
					itemsFrom: "@/tasks/artifacts/file-loop/items.json",
					parseAs: "json-array",
					body: [{ id: "extract", type: "prompt", config: { prompt: "Extract." } }],
				},
			],
		})

		expect(task.steps[0]).toMatchObject({
			type: "loop",
			id: "review-each",
			itemsFrom: "@/tasks/artifacts/file-loop/items.json",
		})
		expect(lintTaskDefinition(task)).toMatchObject({ ok: true, errors: [] })
	})

	it("requires exactly one loop source", () => {
		expect(() =>
			validateTaskDefinition({
				id: "missing-loop-source",
				name: "Missing Loop Source",
				enabled: false,
				schedule: null,
				steps: [{ type: "loop", id: "each", parseAs: "json-array", body: [] }],
			}),
		).toThrow(/must set exactly one of stepId or itemsFrom/)

		expect(() =>
			validateTaskDefinition({
				id: "duplicate-loop-source",
				name: "Duplicate Loop Source",
				enabled: false,
				schedule: null,
				steps: [
					{
						type: "loop",
						id: "each",
						stepId: "items",
						itemsFrom: "@/items.json",
						parseAs: "json-array",
						body: [],
					},
				],
			}),
		).toThrow(/must set exactly one of stepId or itemsFrom/)
	})

	it("rejects unknown loop parse modes", () => {
		expect(() =>
			validateTaskDefinition({
				id: "bad-loop",
				name: "Bad loop",
				enabled: false,
				schedule: null,
				steps: [
					{
						type: "loop",
						id: "review-each",
						stepId: "collect",
						parseAs: "json",
						body: [],
					},
				],
			}),
		).toThrow(/parseAs must be "lines" or "json-array"/)
	})

	it("accepts deterministic until stop conditions", () => {
		const task = validateTaskDefinition({
			id: "retry-json",
			name: "Retry JSON",
			enabled: false,
			schedule: null,
			steps: [
				{
					type: "until",
					id: "retry",
					maxIterations: 5,
					stopStepId: "validate",
					stopPath: "valid",
					stopEquals: true,
					body: [{ type: "shell", id: "validate", config: { command: "printf true", outputType: "json" } }],
				},
			],
		})

		expect(task.steps[0]).toMatchObject({
			type: "until",
			id: "retry",
			stopStepId: "validate",
			stopPath: "valid",
			stopEquals: true,
		})
	})

	it("requires a prompt condition or deterministic stop condition for until steps", () => {
		expect(() =>
			validateTaskDefinition({
				id: "bad-until",
				name: "Bad Until",
				enabled: false,
				schedule: null,
				steps: [{ type: "until", id: "retry", maxIterations: 5, body: [] }],
			}),
		).toThrow(/must set condition or stopStepId/)

		expect(() =>
			validateTaskDefinition({
				id: "bad-until-stop",
				name: "Bad Until Stop",
				enabled: false,
				schedule: null,
				steps: [{ type: "until", id: "retry", maxIterations: 5, stopStepId: "validate", body: [] }],
			}),
		).toThrow(/stopEquals is required/)
	})

	it("lints deterministic until stop steps outside the until body", () => {
		const task = validateTaskDefinition({
			id: "bad-until-stop-scope",
			name: "Bad Until Stop Scope",
			enabled: false,
			schedule: null,
			steps: [
				{
					type: "until",
					id: "retry",
					maxIterations: 5,
					stopStepId: "validate",
					stopPath: "valid",
					stopEquals: true,
					body: [{ type: "shell", id: "write", config: { command: "printf done" } }],
				},
				{ type: "shell", id: "validate", config: { command: "printf true", outputType: "json" } },
			],
		})

		expect(lintTaskDefinition(task)).toMatchObject({
			ok: false,
			errors: ['Until "retry" references missing body stop step "validate"'],
		})
	})

	it("rejects old snake_case structured task aliases", () => {
		expect(() =>
			validateTaskDefinition({
				id: "old-loop",
				name: "Old Loop",
				enabled: false,
				schedule: null,
				steps: [
					{
						type: "loop",
						id: "review-each",
						step_id: "collect",
						body: [],
					},
				],
			}),
		).toThrow(/steps\[0\]\.step_id is not supported/)

		expect(() =>
			validateTaskDefinition({
				id: "old-schedule",
				name: "Old Schedule",
				enabled: false,
				schedule: null,
				schedulePolicy: { stale_after_seconds: 3600 },
				steps: [],
			}),
		).toThrow(/schedulePolicy\.stale_after_seconds is not supported/)

		expect(() =>
			validateTaskDefinition({
				id: "old-top-level-schedule",
				name: "Old Top Level Schedule",
				enabled: false,
				schedule: null,
				schedule_policy: { staleAfterSeconds: 3600 },
				steps: [],
			}),
		).toThrow(/task\.schedule_policy is not supported/)
	})

	it("rejects unknown top-level task metadata", () => {
		expect(() =>
			validateTaskDefinition({
				id: "typo",
				name: "Typo",
				enabled: false,
				schedule: null,
				schedul: "* * * * *",
				steps: [],
			}),
		).toThrow(/task\.schedul is not supported/)
	})

	it("lints dependency cycles", () => {
		const task = validateTaskDefinition({
			id: "cycle",
			name: "Cycle",
			enabled: false,
			schedule: null,
			steps: [
				{ id: "one", type: "prompt", config: { prompt: "one" }, dependsOn: ["two"] },
				{ id: "two", type: "prompt", config: { prompt: "two" }, dependsOn: ["one"] },
			],
		})

		const result = lintTaskDefinition(task)
		expect(result.ok).toBe(false)
		expect(result.errors.join("\n")).toMatch(/cycle/)
	})
})
