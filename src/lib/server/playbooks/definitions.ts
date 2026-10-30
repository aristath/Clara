import type { DefinitionLintResult, PlaybookDefinition, PlaybookDefinitionEntry } from "$lib/types/playbook"
import { definitionQuery, type DefinitionStoreOptions } from "./definition-engine"
export type { DefinitionStoreOptions } from "./definition-engine"
function valid(playbook: PlaybookDefinitionEntry): playbook is PlaybookDefinition {
	return playbook.invalid !== true
}
export function listPlaybookEntries(options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry[] {
	return definitionQuery<PlaybookDefinitionEntry[]>("list", [], options).sort(
		(a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
	)
}
export function listPlaybooks(options: DefinitionStoreOptions = {}): PlaybookDefinition[] {
	return listPlaybookEntries(options).filter(valid)
}
export function getPlaybookEntry(id: string, options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry | null {
	return listPlaybookEntries(options).find((p) => p.id === id) ?? null
}
export function getPlaybook(id: string, options: DefinitionStoreOptions = {}): PlaybookDefinition | null {
	const result = getPlaybookEntry(id, options)
	return result && valid(result) ? result : null
}
export function getPlaybookByName(name: string, options: DefinitionStoreOptions = {}): PlaybookDefinition | null {
	const needle = name.trim().toLowerCase()
	return needle
		? (listPlaybooks(options).find((p) => p.id.toLowerCase() === needle || p.name.toLowerCase() === needle) ?? null)
		: null
}
export function serializePlaybook<T extends PlaybookDefinitionEntry>(playbook: T): T {
	const { playbookDir, ...rest } = playbook
	if (playbookDir && rest.cwd === playbookDir) delete rest.cwd
	return { ...rest, format: "folder" } as T
}
export function createPlaybook(name: string, options: DefinitionStoreOptions = {}): PlaybookDefinition {
	const base =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "playbook"
	return definitionQuery("create", [base, name], options)
}
export function deletePlaybook(id: string, options: DefinitionStoreOptions = {}): boolean {
	return definitionQuery("delete", [id], options)
}
export function lintPlaybook(id: string, options: DefinitionStoreOptions = {}): DefinitionLintResult | null {
	const p = getPlaybookEntry(id, options)
	if (!p) return null
	return { ok: valid(p), errors: p.invalid ? [p.error] : [], warnings: [] }
}
export function playbookDefinitionExists(id: string, options: DefinitionStoreOptions = {}): boolean {
	return getPlaybookEntry(id, options) !== null
}
