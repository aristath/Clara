import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	deletePlaybookMarkdownFile,
	playbookMarkdownToDefinition,
	readPlaybookMarkdownFile,
	writePlaybookMarkdownFile,
	writePlaybookMarkdownSource,
} from "./markdown"

const tempDirs: string[] = []

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "assistant-playbook-markdown-"))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe("playbook Markdown files", () => {
	it("round-trips playbook definitions through the file writer", () => {
		const dir = tempDir()

		writePlaybookMarkdownFile(dir, {
			id: "daily-research",
			name: "Daily Research",
			description: "Research once per day.",
			tags: ["research", "scheduled"],
			runAs: "caller",
			enabled: true,
			schedule: "0 9 * * *",
			cwd: "@/playbooks/artifacts/{{playbook-id}}",
			statePath: "@/playbooks/artifacts/daily-research/state.json",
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
		expect(readPlaybookMarkdownFile(join(dir, "daily-research.md"))).toEqual({
			id: "daily-research",
			name: "Daily Research",
			description: "Research once per day.",
			tags: ["research", "scheduled"],
			runAs: "caller",
			enabled: true,
			schedule: "0 9 * * *",
			cwd: "@/playbooks/artifacts/{{playbook-id}}",
			statePath: "@/playbooks/artifacts/daily-research/state.json",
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
		const playbook = playbookMarkdownToDefinition(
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

		expect(playbook.steps).toMatchObject([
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
		const playbook = playbookMarkdownToDefinition(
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
itemsFrom: "@/playbooks/artifacts/file-loop/universe.json"
parseAs: "json-array"
---
`,
			join(tempDir(), "file-loop.md"),
		)

		expect(playbook.steps).toMatchObject([
			{ id: "fetch", type: "shell" },
			{
				id: "each-security",
				type: "loop",
				dependsOn: ["fetch"],
				itemsFrom: "@/playbooks/artifacts/file-loop/universe.json",
				parseAs: "json-array",
			},
		])
	})

	it("parses deterministic until stop metadata", () => {
		const playbook = playbookMarkdownToDefinition(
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

		expect(playbook.steps[0]).toMatchObject({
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
		const playbook = playbookMarkdownToDefinition(
			`---
name: "Tool Playbook"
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
			join(tempDir(), "tool-playbook.md"),
		)

		expect(playbook.steps).toEqual([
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

		writePlaybookMarkdownFile(dir, {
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
					itemsFrom: "@/playbooks/artifacts/file-loop/universe.json",
					parseAs: "json-array",
					body: [],
				},
			],
		})

		expect(readPlaybookMarkdownFile(join(dir, "file-loop.md")).steps[1]).toMatchObject({
			id: "each-security",
			type: "loop",
			dependsOn: ["fetch"],
			itemsFrom: "@/playbooks/artifacts/file-loop/universe.json",
			parseAs: "json-array",
		})
	})

	it("round-trips deterministic until stop metadata", () => {
		const dir = tempDir()

		writePlaybookMarkdownFile(dir, {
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

		expect(readPlaybookMarkdownFile(join(dir, "retry-json.md")).steps[0]).toMatchObject({
			id: "retry",
			type: "until",
			maxIterations: 5,
			stopStepId: "validate",
			stopPath: "valid",
			stopEquals: true,
		})
	})

	it("parses inline prompt and shell steps", () => {
		const playbook = playbookMarkdownToDefinition(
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

		expect(playbook.steps).toMatchObject([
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

	it("does not treat fenced step delimiters as playbook steps", () => {
		const playbook = playbookMarkdownToDefinition(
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

		expect(playbook.steps).toHaveLength(1)
		expect(playbook.steps[0]).toMatchObject({
			id: "fetch",
			type: "shell",
			config: { command: "echo start\n--- step\necho done" },
		})
	})

	it("rejects unclosed fenced blocks before they swallow following steps", () => {
		expect(() =>
			playbookMarkdownToDefinition(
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

	it("rejects legacy playbook reference steps", () => {
		expect(() =>
			playbookMarkdownToDefinition(
				`---
name: "Legacy Playbook Ref"
enabled: false
schedule: null
---

--- step
id: "run"
playbook: "run-command"
---
`,
				join(tempDir(), "legacy-playbook-ref.md"),
			),
		).toThrow(/must set type/)
	})

	it("rejects explicit legacy playbook step types", () => {
		expect(() =>
			playbookMarkdownToDefinition(
				`---
name: "Legacy Playbook Ref"
enabled: false
schedule: null
---

--- step
id: "run"
type: "playbook"
playbook: "run-command"
---
`,
				join(tempDir(), "legacy-playbook-ref.md"),
			),
		).toThrow(/type must be "prompt", "magi", "shell", or "tool"/)
	})

	it("rejects unknown loop parse modes", () => {
		expect(() =>
			playbookMarkdownToDefinition(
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

	it("rejects old snake_case playbook and step metadata aliases", () => {
		expect(() =>
			playbookMarkdownToDefinition(
				`---
name: "Old Schedule"
enabled: false
schedule: null
stale_after_seconds: 3600
---
`,
				join(tempDir(), "old-schedule.md"),
			),
		).toThrow(/Unknown playbook metadata key "stale_after_seconds"/)

		expect(() =>
			playbookMarkdownToDefinition(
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
			playbookMarkdownToDefinition(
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

		expect(() => readPlaybookMarkdownFile(file)).toThrow(/must match filename/)
	})

	it("rejects invalid ids before constructing file paths", () => {
		const dir = tempDir()

		expect(() => deletePlaybookMarkdownFile(dir, "../outside")).toThrow(/Invalid playbook id/)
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

		writePlaybookMarkdownSource(dir, "edited", source)

		expect(readPlaybookMarkdownFile(join(dir, "edited.md"))).toMatchObject({ id: "edited", name: "Edited" })
		expect(readFileSync(join(dir, "edited.md"), "utf8")).toBe(source)
	})
})
