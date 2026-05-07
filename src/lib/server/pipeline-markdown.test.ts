import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
	deletePipelineMarkdownFile,
	pipelineMarkdownToDefinition,
	readPipelineMarkdownFile,
	writePipelineMarkdownFile,
	writePipelineMarkdownSource,
} from './pipeline-markdown'

const tempDirs: string[] = []

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), 'assistant-pipeline-markdown-'))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('pipeline Markdown files', () => {
	it('round-trips pipeline definitions through the file writer', () => {
		const dir = tempDir()

		writePipelineMarkdownFile(dir, {
			id: 'daily-research',
			name: 'Daily Research',
			description: 'Research once per day.',
			enabled: true,
			schedule: '0 9 * * *',
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: 'idle', priority: 1 },
			steps: [{ id: 'research', type: 'prompt', timeout: 360, label: 'Research', config: { prompt: 'Research.' } }],
		})

		expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([])
		expect(readPipelineMarkdownFile(join(dir, 'daily-research.md'))).toEqual({
			id: 'daily-research',
			name: 'Daily Research',
			description: 'Research once per day.',
			enabled: true,
			schedule: '0 9 * * *',
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: 'idle', priority: 1 },
			steps: [{ id: 'research', type: 'prompt', timeout: 360, label: 'Research', config: { prompt: 'Research.' } }],
		})
	})

	it('parses nested control flow from explicit parent links', () => {
		const pipeline = pipelineMarkdownToDefinition(`---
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
`, join(tempDir(), 'memory-review.md'))

		expect(pipeline.steps).toMatchObject([
			{ id: 'collect', type: 'prompt', config: { prompt: 'Collect windows.', outputType: 'json' } },
			{
				type: 'loop',
				id: 'review-each',
				label: 'Review Each',
				body: [
					{
						type: 'condition',
						id: 'should-store',
						yes: [{ id: 'store', type: 'shell', config: { command: "echo '{{item}}'" } }],
						no: [],
					},
				],
			},
		])
	})

	it('parses inline prompt and shell steps', () => {
		const pipeline = pipelineMarkdownToDefinition(`---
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
---

\`\`\`bash
node scripts/fetch.mjs
\`\`\`
`, join(tempDir(), 'inline.md'))

		expect(pipeline.steps).toMatchObject([
			{
				id: 'pick-result',
				type: 'prompt',
				config: { prompt: 'Goal: keep this line.\nPick one.\n\n## Output\nReturn JSON.', outputType: 'json' },
				timeout: 90,
			},
			{
				id: 'fetch',
				type: 'shell',
				config: { command: 'node scripts/fetch.mjs', cwd: '@/' },
			},
		])
	})

	it('does not treat fenced step delimiters as pipeline steps', () => {
		const pipeline = pipelineMarkdownToDefinition(`---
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
`, join(tempDir(), 'fenced.md'))

		expect(pipeline.steps).toHaveLength(1)
		expect(pipeline.steps[0]).toMatchObject({
			id: 'fetch',
			type: 'shell',
			config: { command: 'echo start\n--- step\necho done' },
		})
	})

	it('rejects unclosed fenced blocks before they swallow following steps', () => {
		expect(() => pipelineMarkdownToDefinition(`---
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
`, join(tempDir(), 'broken-fence.md'))).toThrow(/Unclosed fenced block/)
	})

	it('rejects legacy task reference steps', () => {
		expect(() => pipelineMarkdownToDefinition(`---
name: "Legacy Task Ref"
enabled: false
schedule: null
---

--- step
id: "run"
task: "run-command"
---
`, join(tempDir(), 'legacy-task-ref.md'))).toThrow(/must set type/)
	})

	it('rejects explicit legacy task step types', () => {
		expect(() => pipelineMarkdownToDefinition(`---
name: "Legacy Task Ref"
enabled: false
schedule: null
---

--- step
id: "run"
type: "task"
task: "run-command"
---
`, join(tempDir(), 'legacy-task-ref.md'))).toThrow(/type must be "prompt", "magi", or "shell"/)
	})

	it('rejects unknown loop parse modes', () => {
		expect(() => pipelineMarkdownToDefinition(`---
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
`, join(tempDir(), 'bad-loop.md'))).toThrow(/parseAs must be "lines" or "json-array"/)
	})

	it('rejects unknown step metadata instead of swallowing prompt prose', () => {
		expect(() => pipelineMarkdownToDefinition(`---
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
`, join(tempDir(), 'bad.md'))).toThrow(/Unknown step "pick" key "Goal"/)
	})

	it('rejects filename/id drift', () => {
		const dir = tempDir()
		const file = join(dir, 'expected-id.md')
		writeFileSync(file, `---
id: "different-id"
name: "Different Id"
enabled: false
schedule: null
---
`, 'utf8')

		expect(() => readPipelineMarkdownFile(file)).toThrow(/must match filename/)
	})

	it('rejects invalid ids before constructing file paths', () => {
		const dir = tempDir()

		expect(() => deletePipelineMarkdownFile(dir, '../outside')).toThrow(/Invalid pipeline id/)
	})

	it('preserves edited source when saving from Markdown', () => {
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

		writePipelineMarkdownSource(dir, 'edited', source)

		expect(readPipelineMarkdownFile(join(dir, 'edited.md'))).toMatchObject({ id: 'edited', name: 'Edited' })
		expect(readFileSync(join(dir, 'edited.md'), 'utf8')).toBe(source)
	})
})
