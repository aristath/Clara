import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deletePipelineJsonFile, readPipelineJsonFile, writePipelineJsonFile } from './pipeline-json'

const tempDirs: string[] = []

function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), 'assistant-pipeline-json-'))
	tempDirs.push(dir)
	return dir
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('pipeline JSON files', () => {
	it('round-trips pipeline definitions through the file writer', () => {
		const dir = tempDir()

		writePipelineJsonFile(dir, {
			id: 'daily-research',
			name: 'Daily Research',
			description: 'Research once per day.',
			enabled: true,
			schedule: '0 9 * * *',
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: 'idle', priority: 1 },
			steps: [{ id: 'research', task: 'research-query', timeout: 360 }],
		})

		expect(readdirSync(dir).filter((name) => name.includes('.tmp'))).toEqual([])
		expect(readPipelineJsonFile(join(dir, 'daily-research.json'))).toEqual({
			id: 'daily-research',
			name: 'Daily Research',
			description: 'Research once per day.',
			enabled: true,
			schedule: '0 9 * * *',
			schedulePolicy: { staleAfterSeconds: 86400, runWhen: 'idle', priority: 1 },
			steps: [{ id: 'research', task: 'research-query', timeout: 360 }],
		})
	})

	it('rejects filename/id drift', () => {
		const dir = tempDir()
		const file = join(dir, 'expected-id.json')
		writeFileSync(file, JSON.stringify({
			id: 'different-id',
			name: 'Different Id',
			enabled: false,
			schedule: null,
			steps: [],
		}), 'utf8')

		expect(() => readPipelineJsonFile(file)).toThrow(/must match filename/)
	})

	it('rejects invalid ids before constructing file paths', () => {
		const dir = tempDir()

		expect(() => deletePipelineJsonFile(dir, '../outside')).toThrow(/Invalid pipeline id/)
	})
})
