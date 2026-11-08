import { describe, expect, it } from "vitest"
import { interpretationCall } from "./interpretation-engine"
import type { DefinitionLintResult, PlaybookDefinition } from "$lib/types/playbook"

const validatePlaybookDefinition = (value: unknown) => interpretationCall<PlaybookDefinition>("validate", [value])
const lintPlaybookDefinition = (value: unknown) => interpretationCall<DefinitionLintResult>("lint", [value])

describe("validatePlaybookDefinition", () => {
	it("preserves literal input declarations in durable definitions and rejects invalid names", () => {
		const definition = { id: "literal", name: "Literal", enabled: false, schedule: null, steps: [] }
		expect(
			validatePlaybookDefinition({ ...definition, verbatimInputs: ["prompt", "entities", "prompt"] })
				.verbatimInputs,
		).toEqual(["prompt", "entities"])
		for (const value of [null, "prompt", [1], [""], ["bad-name"]])
			expect(() => validatePlaybookDefinition({ ...definition, verbatimInputs: value })).toThrow(
				"verbatimInputs must be an array of input names",
			)
	})
	it("validates inline prompt, MAGI, shell, and tool steps", () => {
		const playbook = validatePlaybookDefinition({
			id: "inline",
			name: "Inline",
			tags: ["research", "scheduled", "  "],
			enabled: false,
			schedule: null,
			cwd: "@/playbooks/artifacts/{{playbook-id}}",
			statePath: "@/playbooks/artifacts/inline/state.json",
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
					config: { tool: "todo_query", args: { query: { text: "garden" } }, outputType: "json" },
				},
			],
		})

		expect(playbook.tags).toEqual(["research", "scheduled"])
		expect(playbook.cwd).toBe("@/playbooks/artifacts/{{playbook-id}}")
		expect(playbook.statePath).toBe("@/playbooks/artifacts/inline/state.json")
		expect(playbook.steps).toMatchObject([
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
				config: { tool: "todo_query", args: { query: { text: "garden" } }, outputType: "json" },
			},
		])
	})

	it("rejects tool steps with non-object args", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "bad-tool-args",
				name: "Bad Tool Args",
				enabled: false,
				schedule: null,
				steps: [{ id: "query", type: "tool", config: { tool: "todo_query", args: ["EXAMPLE.US"] } }],
			}),
		).toThrow(/config\.args must be an object/)
	})

	it("rejects unknown step resume policies", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "bad-resume-policy",
				name: "Bad Resume Policy",
				enabled: false,
				schedule: null,
				statePath: "@/playbooks/artifacts/inline/state.json",
				steps: [{ id: "store", type: "shell", resumePolicy: "sometimes", config: { command: "echo nope" } }],
			}),
		).toThrow(/resumePolicy must be/)
	})

	it("validates lightweight control-flow steps", () => {
		const playbook = validatePlaybookDefinition({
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

		expect(playbook.steps[1]).toMatchObject({
			type: "loop",
			id: "review-each",
			stepId: "collect",
			body: [
				{ id: "extract", type: "prompt" },
				{ type: "condition", id: "has-memory" },
			],
		})
	})

	it("rejects steps that omit type instead of treating them as external playbook references", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "old-playbook-ref",
				name: "Old playbook ref",
				enabled: false,
				schedule: null,
				steps: [{ id: "one", playbook: "legacy-playbook" }],
			}),
		).toThrow(/type must be/)
	})

	it("rejects explicit legacy playbook step types", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "old-playbook-ref",
				name: "Old playbook ref",
				enabled: false,
				schedule: null,
				steps: [{ id: "one", type: "playbook", playbook: "legacy-playbook" }],
			}),
		).toThrow(/steps\[0\]\.type must be/)
	})

	it("rejects present steps values that are not arrays", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "bad-steps",
				name: "Bad steps",
				enabled: false,
				schedule: null,
				steps: {},
			}),
		).toThrow(/steps must be an array/)

		expect(() =>
			validatePlaybookDefinition({
				id: "null-steps",
				name: "Null steps",
				enabled: false,
				schedule: null,
				steps: null,
			}),
		).toThrow(/steps must be an array/)
	})

	it("lints loop source references", () => {
		const playbook = validatePlaybookDefinition({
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

		const result = lintPlaybookDefinition(playbook)
		expect(result.ok).toBe(false)
		expect(result.errors).toEqual(['Loop "review-each" references missing source step "collect"'])
	})

	it("accepts file-backed loop sources without requiring a source step", () => {
		const playbook = validatePlaybookDefinition({
			id: "file-loop",
			name: "File Loop",
			enabled: false,
			schedule: null,
			steps: [
				{
					type: "loop",
					id: "review-each",
					itemsFrom: "@/playbooks/artifacts/file-loop/items.json",
					parseAs: "json-array",
					body: [{ id: "extract", type: "prompt", config: { prompt: "Extract." } }],
				},
			],
		})

		expect(playbook.steps[0]).toMatchObject({
			type: "loop",
			id: "review-each",
			itemsFrom: "@/playbooks/artifacts/file-loop/items.json",
		})
		expect(lintPlaybookDefinition(playbook)).toMatchObject({ ok: true, errors: [] })
	})

	it("requires exactly one loop source", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "missing-loop-source",
				name: "Missing Loop Source",
				enabled: false,
				schedule: null,
				steps: [{ type: "loop", id: "each", parseAs: "json-array", body: [] }],
			}),
		).toThrow(/must set exactly one of stepId or itemsFrom/)

		expect(() =>
			validatePlaybookDefinition({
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
			validatePlaybookDefinition({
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
		const playbook = validatePlaybookDefinition({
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

		expect(playbook.steps[0]).toMatchObject({
			type: "until",
			id: "retry",
			stopStepId: "validate",
			stopPath: "valid",
			stopEquals: true,
		})
	})

	it("requires a prompt condition or deterministic stop condition for until steps", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "bad-until",
				name: "Bad Until",
				enabled: false,
				schedule: null,
				steps: [{ type: "until", id: "retry", maxIterations: 5, body: [] }],
			}),
		).toThrow(/must set condition or stopStepId/)

		expect(() =>
			validatePlaybookDefinition({
				id: "bad-until-stop",
				name: "Bad Until Stop",
				enabled: false,
				schedule: null,
				steps: [{ type: "until", id: "retry", maxIterations: 5, stopStepId: "validate", body: [] }],
			}),
		).toThrow(/stopEquals is required/)
	})

	it("lints deterministic until stop steps outside the until body", () => {
		const playbook = validatePlaybookDefinition({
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

		expect(lintPlaybookDefinition(playbook)).toMatchObject({
			ok: false,
			errors: ['Until "retry" references missing body stop step "validate"'],
		})
	})

	it("rejects old snake_case structured playbook aliases", () => {
		expect(() =>
			validatePlaybookDefinition({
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
			validatePlaybookDefinition({
				id: "old-schedule",
				name: "Old Schedule",
				enabled: false,
				schedule: null,
				schedulePolicy: { stale_after_seconds: 3600 },
				steps: [],
			}),
		).toThrow(/schedulePolicy\.stale_after_seconds is not supported/)

		expect(() =>
			validatePlaybookDefinition({
				id: "old-top-level-schedule",
				name: "Old Top Level Schedule",
				enabled: false,
				schedule: null,
				schedule_policy: { staleAfterSeconds: 3600 },
				steps: [],
			}),
		).toThrow(/playbook\.schedule_policy is not supported/)
	})

	it("rejects unknown top-level playbook metadata", () => {
		expect(() =>
			validatePlaybookDefinition({
				id: "typo",
				name: "Typo",
				enabled: false,
				schedule: null,
				schedul: "* * * * *",
				steps: [],
			}),
		).toThrow(/playbook\.schedul is not supported/)
	})

	it("lints dependency cycles", () => {
		const playbook = validatePlaybookDefinition({
			id: "cycle",
			name: "Cycle",
			enabled: false,
			schedule: null,
			steps: [
				{ id: "one", type: "prompt", config: { prompt: "one" }, dependsOn: ["two"] },
				{ id: "two", type: "prompt", config: { prompt: "two" }, dependsOn: ["one"] },
			],
		})

		const result = lintPlaybookDefinition(playbook)
		expect(result.ok).toBe(false)
		expect(result.errors.join("\n")).toMatch(/cycle/)
	})
})
