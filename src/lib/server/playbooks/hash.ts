import type { PlaybookDefinition } from "$lib/types/playbook"
import { interpretationCall } from "./interpretation-engine.ts"
export function playbookContentHash(playbook: PlaybookDefinition): string {
	return interpretationCall("hash", [playbook])
}
