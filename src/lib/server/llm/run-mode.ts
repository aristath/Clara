import type { RunMode } from "$lib/run-mode"
import { llmString } from "./strings"

export function runModeInstruction(mode: RunMode): string {
	return llmString(`run_modes.${mode}`)
}
