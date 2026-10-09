import type { ToolResult } from "../types"

/** Carry saved output references to the caller without regenerating or copying assets. */
export function workflowOutputs(results: (ToolResult | null)[]): Pick<ToolResult, "attachments" | "artifacts"> {
	const attachments = new Map<string, NonNullable<ToolResult["attachments"]>[number]>()
	const artifacts = new Map<string, NonNullable<ToolResult["artifacts"]>[number]>()
	for (const result of results) {
		for (const attachment of result?.attachments ?? []) attachments.set(attachment.assetId, attachment)
		for (const artifact of result?.artifacts ?? []) artifacts.set(JSON.stringify(artifact), artifact)
	}
	return {
		...(attachments.size ? { attachments: [...attachments.values()] } : {}),
		...(artifacts.size ? { artifacts: [...artifacts.values()] } : {}),
	}
}
