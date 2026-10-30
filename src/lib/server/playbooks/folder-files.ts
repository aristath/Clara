import type { PlaybookDefinition, PlaybookFileContent, PlaybookFileInfo, PlaybookMetaPatch } from "$lib/types/playbook"
import { definitionQuery, type DefinitionStoreOptions } from "./definition-engine"
export function isFolderPlaybook(id: string, options: DefinitionStoreOptions = {}): boolean {
	return definitionQuery("isFolder", [id], options)
}
export function ensureUserFolderCopy(id: string, options: DefinitionStoreOptions = {}): string {
	return definitionQuery("copy", [id], options)
}
export function listFolderPlaybookFiles(id: string, options: DefinitionStoreOptions = {}): PlaybookFileInfo[] {
	const files = definitionQuery<PlaybookFileInfo[]>("files", [id], options)
	const rank = (name: string) => (name === "playbook.json" ? 0 : name === "playbook.js" ? 1 : 2)
	return files.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
}
export function readFolderPlaybookFile(
	id: string,
	name: string,
	options: DefinitionStoreOptions = {},
): PlaybookFileContent {
	return definitionQuery("readFile", [id, name], options)
}
export function writeFolderPlaybookFile(
	id: string,
	name: string,
	content: string,
	options: DefinitionStoreOptions = {},
): PlaybookFileInfo {
	return definitionQuery("writeFile", [id, name, content], options)
}
export function createFolderPlaybookFile(
	id: string,
	name: string,
	content = "",
	options: DefinitionStoreOptions = {},
): PlaybookFileInfo {
	return definitionQuery("createFile", [id, name, content], options)
}
export function deleteFolderPlaybookFile(id: string, name: string, options: DefinitionStoreOptions = {}): void {
	definitionQuery("deleteFile", [id, name], options)
}
export function readFolderPlaybookMeta(id: string, options: DefinitionStoreOptions = {}): Record<string, unknown> {
	return definitionQuery("readMeta", [id], options)
}
export function updateFolderPlaybookMeta(
	id: string,
	patch: PlaybookMetaPatch,
	options: DefinitionStoreOptions = {},
): PlaybookDefinition {
	// JSON cannot distinguish a non-finite number from an intentional null deletion.
	for (const [field, value] of [
		["timeout", patch.timeout],
		["staleAfterSeconds", patch.schedulePolicy?.staleAfterSeconds],
	] as const) {
		if (typeof value === "number" && !Number.isFinite(value))
			throw new Error(`${field} must be a non-negative number`)
	}
	return definitionQuery("updateMeta", [id, patch], options)
}
