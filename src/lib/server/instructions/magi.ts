import type { ToolResult } from "../tools/types"

export const MAGI_REVIEWERS = ["magi-melchior", "magi-balthasar", "magi-caspar"] as const

export function parseMagiVote(text: string) {
	const match = [...text.matchAll(/^\s*VOTE:\s*(approve|reject)\s*\r?\n\s*REASONING:\s*([^\r\n]+)/gim)].at(-1)
	return match ? { vote: match[1].toLowerCase(), reasoning: match[2].trim() } : undefined
}

/** Tally saved independent votes; aggregation needs no additional model call. */
export function magiVerdict(results: (ToolResult | null | undefined)[]): ToolResult {
	const votes = MAGI_REVIEWERS.map((agent, index) => {
		const result = results[index]
		const parsed = result?.ok ? parseMagiVote(result.text) : undefined
		return {
			agent,
			vote: parsed?.vote,
			reasoning: parsed?.reasoning ?? result?.text ?? "Reviewer result is missing.",
		}
	})
	const complete = votes.every((v) => v.vote)
	const approvals = votes.filter((v) => v.vote === "approve").length
	const decision = complete ? (approvals >= 2 ? "approve" : "reject") : "error"
	const dissent = votes.filter((v) => v.vote !== decision)
	return {
		ok: complete,
		text: [
			"=== MAGI VERDICT ===",
			`CONSENSUS: ${decision}`,
			`TALLY: ${approvals}/3`,
			...votes.map((v) => `${v.agent.slice(5).toUpperCase()}: ${v.vote ?? "error"} — ${v.reasoning}`),
			`DISSENT: ${dissent.map((v) => `${v.agent.slice(5)}: ${v.reasoning}`).join("; ") || "none"}`,
			"=== END VERDICT ===",
		].join("\n"),
		data: { decision, votes },
	}
}
