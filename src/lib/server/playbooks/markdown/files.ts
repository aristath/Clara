import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { validatePlaybookDefinition } from "../validation"
import { playbookToMarkdown } from "./format"
import { playbookMarkdownToDefinition } from "./parse"
import { PLAYBOOK_EXT, PLAYBOOK_ID_RE } from "./types"
import type { PlaybookDefinition } from "$lib/types/playbook"

export interface PlaybookMarkdownReadResult {
	id: string
	file: string
	playbook?: PlaybookDefinition
	error?: string
}

export function readPlaybookMarkdownFile(file: string): PlaybookDefinition {
	return playbookMarkdownToDefinition(readFileSync(file, "utf8"), file)
}

export function readPlaybookMarkdownSource(dir: string, id: string): string | null {
	const file = playbookMarkdownPath(dir, id)
	if (!existsSync(file)) return null
	return readFileSync(file, "utf8")
}

export function readPlaybookMarkdownDir(dir: string): PlaybookDefinition[] {
	return readPlaybookMarkdownDirSafe(dir).flatMap((result) => (result.playbook ? [result.playbook] : []))
}

export function readPlaybookMarkdownDirSafe(dir: string): PlaybookMarkdownReadResult[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(PLAYBOOK_EXT))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => {
			const file = join(dir, filename)
			try {
				const playbook = readPlaybookMarkdownFile(file)
				return { id: playbook.id, file, playbook }
			} catch (err: unknown) {
				return {
					id: basename(filename, PLAYBOOK_EXT),
					file,
					error: err instanceof Error ? err.message : String(err),
				}
			}
		})
}

export function playbookMarkdownPath(dir: string, id: string): string {
	if (!PLAYBOOK_ID_RE.test(id)) throw new Error(`Invalid playbook id "${id}"`)
	return join(dir, `${id}${PLAYBOOK_EXT}`)
}

export function playbookMarkdownFileExists(dir: string, id: string): boolean {
	return existsSync(playbookMarkdownPath(dir, id))
}

export function writePlaybookMarkdownFile(dir: string, playbook: PlaybookDefinition): PlaybookDefinition {
	const normalized = validatePlaybookDefinition(playbook)
	mkdirSync(dir, { recursive: true })
	writeFileAtomic(playbookMarkdownPath(dir, normalized.id), playbookToMarkdown(normalized))
	return normalized
}

export function writePlaybookMarkdownSource(dir: string, id: string, source: string): PlaybookDefinition {
	mkdirSync(dir, { recursive: true })
	const file = playbookMarkdownPath(dir, id)
	const normalized = playbookMarkdownToDefinition(source, file)
	writeFileAtomic(file, source.endsWith("\n") ? source : `${source}\n`)
	return normalized
}

export function deletePlaybookMarkdownFile(dir: string, id: string): boolean {
	const file = playbookMarkdownPath(dir, id)
	if (!existsSync(file)) return false
	unlinkSync(file)
	return true
}

export function writeFileAtomic(file: string, content: string): void {
	const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
	try {
		writeFileSync(temp, content, "utf8")
		renameSync(temp, file)
	} catch (err) {
		try {
			if (existsSync(temp)) unlinkSync(temp)
		} catch {
			// Preserve the original write/rename failure.
		}
		throw err
	}
}
