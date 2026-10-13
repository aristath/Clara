import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	deleteTaskMarkdownFile,
	taskMarkdownToDefinition,
	readTaskMarkdownFile,
	writeTaskMarkdownFile,
	writeTaskMarkdownSource,
} from "./markdown"

const tempDirs: string[] = []

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "assistant-task-markdown-"))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("task Markdown files", () => {
	it("round-trips task definitions through the file writer", () => {
		const dir = tempDir()

		writeTaskMarkdownFile(dir, {
			id: "daily-research",
			name: "Daily Research",
			description: "Research once per day.",
			tags: ["research", "scheduled"],
			enabled: true,
			schedule: "0 9 * * *",
			cwd: "@/tasks/artifacts/{{task-id}}",
			statePath: "@/tasks/artifacts/daily-research/state.json",
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: "idle", priority: 1 },
			steps: [
				{
					id: "research",
					type: "prompt",
					timeout: 360,
					resumePolicy: "idempotent",
					idempotencyKey: "research:daily",
					label: "Research",
					config: { prompt: "Research." },
				},
			],
		})

		expect(readdirSync(dir).filter((name) => name.includes(".tmp"))).toEqual([])
		expect(readTaskMarkdownFile(join(dir, "daily-research.md"))).toEqual({
			id: "daily-research",
			name: "Daily Research",
			description: "Research once per day.",
			tags: ["research", "scheduled"],
			enabled: true,
			schedule: "0 9 * * *",
			cwd: "@/tasks/artifacts/{{task-id}}",
			statePath: "@/tasks/artifacts/daily-research/state.json",
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: "idle", priority: 1 },
			steps: [
				{
					id: "research",
					type: "prompt",
					timeout: 360,
					resumePolicy: "idempotent",
					idempotencyKey: "research:daily",
					label: "Research",
					config: { prompt: "Research." },
				},
			],
		})
	})

	it("parses nested control flow from explicit parent links", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "Memory Review"
enabled: false
schedule: null
---

--- step
id: "collect"
type: "prompt"
output: "json"
---

Collect windows.

--- step
id: "review-each"
label: "Review Each"
type: "loop"
stepId: "collect"
parseAs: "json-array"
---

--- step
id: "should-store"
parent: "review-each"
type: "condition"
question: "Store this?"
---

--- step
id: "store"
parent: "should-store"
branch: "yes"
type: "shell"
---

\`\`\`bash
echo '{{item}}'
\`\`\`
`,
			join(tempDir(), "memory-review.md"),
		)

		expect(task.steps).toMatchObject([
			{ id: "collect", type: "prompt", config: { prompt: "Collect windows.", outputType: "json" } },
			{
				type: "loop",
				id: "review-each",
				label: "Review Each",
				body: [
					{
						type: "condition",
						id: "should-store",
						yes: [{ id: "store", type: "shell", config: { command: "echo '{{item}}'" } }],
						no: [],
					},
				],
			},
		])
	})

	it("parses file-backed loop sources", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "File Loop"
enabled: false
schedule: null
---

--- step
id: "fetch"
type: "shell"
---

\`\`\`bash
touch universe.json
\`\`\`

--- step
id: "each-security"
type: "loop"
dependsOn: "fetch"
itemsFrom: "@/tasks/artifacts/file-loop/universe.json"
parseAs: "json-array"
---
`,
			join(tempDir(), "file-loop.md"),
		)

		expect(task.steps).toMatchObject([
			{ id: "fetch", type: "shell" },
			{
				id: "each-security",
				type: "loop",
				dependsOn: ["fetch"],
				itemsFrom: "@/tasks/artifacts/file-loop/universe.json",
				parseAs: "json-array",
			},
		])
	})

	it("parses deterministic until stop metadata", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "Retry JSON"
enabled: false
schedule: null
---

--- step
id: "retry"
type: "until"
maxIterations: 5
stopStepId: "validate"
stopPath: "valid"
stopEquals: true
---

--- step
id: "validate"
parent: "retry"
type: "shell"
output: "json"
---

\`\`\`bash
printf '{"valid":true}'
\`\`\`
`,
			join(tempDir(), "retry-json.md"),
		)

		expect(task.steps[0]).toMatchObject({
			id: "retry",
			type: "until",
			maxIterations: 5,
			stopStepId: "validate",
			stopPath: "valid",
			stopEquals: true,
			body: [{ id: "validate", type: "shell", config: { outputType: "json" } }],
		})
	})

	it("parses tool steps with JSON args", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "Tool Task"
enabled: false
schedule: null
---

--- step
id: "query"
type: "tool"
tool: "query_memory_ids"
output: "json"
---

\`\`\`json
{
  "tags_all": ["CAT.3750.AS"],
  "where": [
    { "field": "kind", "op": "eq", "value": "research-summary" }
  ]
}
\`\`\`
`,
			join(tempDir(), "tool-task.md"),
		)

		expect(task.steps).toEqual([
			{
				id: "query",
				type: "tool",
				config: {
					tool: "query_memory_ids",
					outputType: "json",
					args: {
						tags_all: ["CAT.3750.AS"],
						where: [{ field: "kind", op: "eq", value: "research-summary" }],
					},
				},
			},
		])
	})

	it("round-trips file-backed loop sources", () => {
		const dir = tempDir()

		writeTaskMarkdownFile(dir, {
			id: "file-loop",
			name: "File Loop",
			enabled: false,
			schedule: null,
			steps: [
				{ id: "fetch", type: "shell", config: { command: "touch universe.json" } },
				{
					id: "each-security",
					type: "loop",
					dependsOn: ["fetch"],
					itemsFrom: "@/tasks/artifacts/file-loop/universe.json",
					parseAs: "json-array",
					body: [],
				},
			],
		})

		expect(readTaskMarkdownFile(join(dir, "file-loop.md")).steps[1]).toMatchObject({
			id: "each-security",
			type: "loop",
			dependsOn: ["fetch"],
			itemsFrom: "@/tasks/artifacts/file-loop/universe.json",
			parseAs: "json-array",
		})
	})

	it("round-trips deterministic until stop metadata", () => {
		const dir = tempDir()

		writeTaskMarkdownFile(dir, {
			id: "retry-json",
			name: "Retry JSON",
			enabled: false,
			schedule: null,
			steps: [
				{
					id: "retry",
					type: "until",
					maxIterations: 5,
					stopStepId: "validate",
					stopPath: "valid",
					stopEquals: true,
					body: [
						{
							id: "validate",
							type: "shell",
							config: { command: "printf '{\"valid\":true}'", outputType: "json" },
						},
					],
				},
			],
		})

		expect(readTaskMarkdownFile(join(dir, "retry-json.md")).steps[0]).toMatchObject({
			id: "retry",
			type: "until",
			maxIterations: 5,
			stopStepId: "validate",
			stopPath: "valid",
			stopEquals: true,
		})
	})

	it("parses inline prompt and shell steps", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "Inline"
enabled: false
schedule: null
---

--- step
id: "pick-result"
type: "prompt"
output: "json"
timeout: 90
---

Goal: keep this line.
Pick one.

## Output
Return JSON.

--- step
id: "fetch"
type: "shell"
cwd: "@/"
output: "json"
---

\`\`\`bash
node scripts/fetch.mjs
\`\`\`
`,
			join(tempDir(), "inline.md"),
		)

		expect(task.steps).toMatchObject([
			{
				id: "pick-result",
				type: "prompt",
				config: { prompt: "Goal: keep this line.\nPick one.\n\n## Output\nReturn JSON.", outputType: "json" },
				timeout: 90,
			},
			{
				id: "fetch",
				type: "shell",
				config: { command: "node scripts/fetch.mjs", cwd: "@/", outputType: "json" },
			},
		])
	})

	it("does not treat fenced step delimiters as task steps", () => {
		const task = taskMarkdownToDefinition(
			`---
name: "Fenced"
enabled: false
schedule: null
---

--- step
id: "fetch"
type: "shell"
---

\`\`\`bash
echo start
--- step
echo done
\`\`\`
`,
			join(tempDir(), "fenced.md"),
		)

		expect(task.steps).toHaveLength(1)
		expect(task.steps[0]).toMatchObject({
			id: "fetch",
			type: "shell",
			config: { command: "echo start\n--- step\necho done" },
		})
	})

	it("rejects unclosed fenced blocks before they swallow following steps", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Broken Fence"
enabled: false
schedule: null
---

--- step
id: "first"
type: "prompt"
---

\`\`\`markdown
## Missing the closing fence.

--- step
id: "second"
type: "shell"
---

\`\`\`bash
echo second
\`\`\`
`,
				join(tempDir(), "broken-fence.md"),
			),
		).toThrow(/Unclosed fenced block/)
	})

	it("rejects legacy task reference steps", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Legacy Task Ref"
enabled: false
schedule: null
---

--- step
id: "run"
task: "run-command"
---
`,
				join(tempDir(), "legacy-task-ref.md"),
			),
		).toThrow(/must set type/)
	})

	it("rejects explicit legacy task step types", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Legacy Task Ref"
enabled: false
schedule: null
---

--- step
id: "run"
type: "task"
task: "run-command"
---
`,
				join(tempDir(), "legacy-task-ref.md"),
			),
		).toThrow(/type must be "prompt", "magi", "shell", or "tool"/)
	})

	it("rejects unknown loop parse modes", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Bad Loop"
enabled: false
schedule: null
---

--- step
id: "items"
type: "prompt"
output: "json"
---
[]

--- step
id: "each"
type: "loop"
stepId: "items"
parseAs: "json"
---
`,
				join(tempDir(), "bad-loop.md"),
			),
		).toThrow(/parseAs must be "lines" or "json-array"/)
	})

	it("rejects old snake_case task and step metadata aliases", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Old Schedule"
enabled: false
schedule: null
stale_after_seconds: 3600
---
`,
				join(tempDir(), "old-schedule.md"),
			),
		).toThrow(/Unknown task metadata key "stale_after_seconds"/)

		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Old Loop"
enabled: false
schedule: null
---

--- step
id: "items"
type: "prompt"
output: "json"
---
[]

--- step
id: "each"
type: "loop"
step_id: "items"
---
`,
				join(tempDir(), "old-loop.md"),
			),
		).toThrow(/Unknown step "each" key "step_id"/)
	})

	it("rejects unknown step metadata instead of swallowing prompt prose", () => {
		expect(() =>
			taskMarkdownToDefinition(
				`---
name: "Bad"
enabled: false
schedule: null
---

--- step
id: "pick"
type: "prompt"
Goal: "this belongs in the body"
---

Pick one.
`,
				join(tempDir(), "bad.md"),
			),
		).toThrow(/Unknown step "pick" key "Goal"/)
	})

	it("rejects filename/id drift", () => {
		const dir = tempDir()
		const file = join(dir, "expected-id.md")
		writeFileSync(
			file,
			`---
id: "different-id"
name: "Different Id"
enabled: false
schedule: null
---
`,
			"utf8",
		)

		expect(() => readTaskMarkdownFile(file)).toThrow(/must match filename/)
	})

	it("rejects invalid ids before constructing file paths", () => {
		const dir = tempDir()

		expect(() => deleteTaskMarkdownFile(dir, "../outside")).toThrow(/Invalid task id/)
	})

	it("preserves edited source when saving from Markdown", () => {
		const dir = tempDir()
		const source = `---
name: "Edited"
enabled: false
schedule: null
---

Human notes stay here.

--- step
id: "run"
type: "shell"
---

\`\`\`bash
echo run
\`\`\`
`

		writeTaskMarkdownSource(dir, "edited", source)

		expect(readTaskMarkdownFile(join(dir, "edited.md"))).toMatchObject({ id: "edited", name: "Edited" })
		expect(readFileSync(join(dir, "edited.md"), "utf8")).toBe(source)
	})
})
