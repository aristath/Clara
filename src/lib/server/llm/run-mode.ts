import type { RunMode } from "@clara/shared"
import { llmString } from "./strings"

export function runModeInstruction(mode: RunMode): string {
	return llmString(`run_modes.${mode}`)
}
