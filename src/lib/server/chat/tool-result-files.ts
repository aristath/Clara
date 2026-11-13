import { getToolJobStore } from "../tools/jobs/runtime-store"
import { toolResultQuery } from "./tool-results-engine.ts"
import { domainQueryAsync } from "../core/domain-client"
import type { ToolResult } from "../tools/types"
import type { AudioPart, ImagePart, VideoPart } from "../../../../apps/clara-ui/src/browser/index.js"

/** Native media visibility/projection; transport loss never changes an accepted action. */
export async function toolResultAttachments(refs: NonNullable<ToolResult["attachments"]>) {
	if (!refs.length) return { parts: [] as (AudioPart | ImagePart | VideoPart)[], notice: "" }
	try {
		const reply = await domainQueryAsync<{ parts: (AudioPart | ImagePart | VideoPart)[]; notice: string }>({
			domain: "result-recovery",
			op: "attachments",
			refs,
		})
		if (reply.error) throw new Error(reply.error)
		return reply.result
	} catch {
		return {
			parts: [],
			notice: refs
				.map(
					(ref) =>
						`\nAttachment ${ref.assetId} was saved, but its chat attachment is unavailable. Do not generate a duplicate automatically.`,
				)
				.join(""),
		}
	}
}

export interface ToolResultFileRef {
	id: string
	path: string
	expiresAt: number
	sha256: string
	sizeBytes: number
	estimatedTokens: number
}

export interface MaterializeInput {
	sessionId?: string
	messageId?: number
	toolCallId: string
	result: string
	/** Canonical ledger reference; no second copy is needed. */
	resultId?: string
	resultUpdatedAt?: number
	maxContextBytes?: number
}

export function materializeToolResult(input: MaterializeInput): {
	contextResult: string
	file: ToolResultFileRef | null
} {
	const saved = toolResultQuery<{ contextResult: string; file: ToolResultFileRef | null }>(
		"materialize-context",
		{ input },
		input.resultId ? undefined : getToolJobStore(),
	)
	// The caller already holds these bytes; do not copy them back from the owner.
	const file = saved.file ? { ...saved.file, content: input.result } : null
	return { ...saved, file }
}
