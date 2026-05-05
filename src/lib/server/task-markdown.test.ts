import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deleteTaskMarkdownFile, readTaskMarkdownFile, writeTaskMarkdownFile } from './task-markdown'

const tempDirs: string[] = []

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), 'assistant-task-markdown-'))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('task Markdown files', () => {
	it('derives the task id from the filename and preserves prompt body text', () => {
		const dir = tempDir()
		const file = join(dir, 'summarize-article.md')
		const prompt = 'Summarize {{article.output}} as JSON.\n\nReturn only durable findings.'
		writeFileSync(file, `---\nname: "Summarize Article"\ntype: "prompt"\ntimeout: 600\noutput: "json"\n---\n${prompt}`, 'utf8')

		expect(readTaskMarkdownFile(file)).toEqual({
			id: 'summarize-article',
			name: 'Summarize Article',
			type: 'prompt',
			timeout: 600,
			config: { prompt, outputType: 'json' },
		})
	})

	it('round-trips multiline shell commands through the file writer', () => {
		const dir = tempDir()
		const command = 'set -euo pipefail\nPATH="$HOME/.npm-global/bin:$PATH" qmd update'

		writeTaskMarkdownFile(dir, {
			id: 'update-wiki-index',
			name: 'Update Wiki Index',
			description: 'Refresh the local QMD wiki index before embeddings are generated.',
			type: 'shell',
			timeout: 300,
			config: { command, cwd: '@/' },
		})
		expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([])

		expect(readTaskMarkdownFile(join(dir, 'update-wiki-index.md'))).toEqual({
			id: 'update-wiki-index',
			name: 'Update Wiki Index',
			description: 'Refresh the local QMD wiki index before embeddings are generated.',
			type: 'shell',
			timeout: 300,
			config: { command, cwd: '@/' },
		})
	})

	it('rejects quoted or non-numeric timeout values instead of disabling timeouts', () => {
		const dir = tempDir()
		const quoted = join(dir, 'quoted-timeout.md')
		const bareString = join(dir, 'string-timeout.md')
		writeFileSync(quoted, '---\nname: "Quoted Timeout"\ntype: "prompt"\ntimeout: "360"\n---\nPrompt', 'utf8')
		writeFileSync(bareString, '---\nname: "String Timeout"\ntype: "prompt"\ntimeout: eventually\n---\nPrompt', 'utf8')

		expect(() => readTaskMarkdownFile(quoted)).toThrow(/timeout must be a number/)
		expect(() => readTaskMarkdownFile(bareString)).toThrow(/timeout must be a number/)
	})

	it('rejects invalid task ids before constructing task file paths', () => {
		const dir = tempDir()

		expect(() => deleteTaskMarkdownFile(dir, '../outside')).toThrow(/Invalid task id/)
	})
})
