import type { ToolResult } from "../tools/types"
import { workflowCall } from "../tools/workflows/engine.ts"

export const MAGI_REVIEWERS = ["magi-melchior", "magi-balthasar", "magi-caspar"] as const

export function parseMagiVote(text: string): { vote: string; reasoning: string } | undefined {
	return workflowCall<{ vote: string; reasoning: string } | null>("vote", { text }) ?? undefined
}

/** Interpret the saved independent votes through the existing native owner. */
export function magiVerdict(results: (ToolResult | null | undefined)[]): ToolResult {
	return workflowCall("magi", { results })
}
