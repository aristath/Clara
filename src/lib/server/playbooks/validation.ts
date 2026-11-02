import type { DefinitionLintResult, PlaybookDefinition } from "$lib/types/playbook"
import { interpretationCall } from "./interpretation-engine.ts"

export function validatePlaybookRunAs(value: unknown): PlaybookDefinition["runAs"] {
	return interpretationCall<PlaybookDefinition["runAs"] | null>("run-as", [value]) ?? undefined
}
export function validateVerbatimInputs(value: unknown): string[] | undefined {
	return interpretationCall<string[] | null>("verbatim", [value]) ?? undefined
}
export function validatePlaybookDefinition(input: unknown): PlaybookDefinition {
	return interpretationCall("validate", [input])
}
export function lintPlaybookDefinition(playbook: PlaybookDefinition): DefinitionLintResult {
	return interpretationCall("lint", [playbook])
}
