import type { ToolResult } from "../types"
import type { JobSummary } from "./model"

export function jobSummary(args: Record<string, unknown>, result: ToolResult | null): JobSummary {
	const short = (value: unknown, limit: number) =>
		typeof value === "string" ? [...value].slice(0, limit).join("") : null
	return {
		argumentsPreview: JSON.stringify(args).slice(0, 160),
		outcomePreview: short(result?.text, 256),
		ok: result?.ok ?? null,
		filename: short(args.filename, 200),
		path: short(args.path, 512),
		assetIds: (result?.attachments ?? [])
			.filter((ref) => !ref.speech)
			.slice(0, 8)
			.map((ref) => ref.assetId.slice(0, 200)),
		artifacts: (result?.artifacts ?? []).slice(0, 8).map((ref) => ({
			id: short(ref.id, 200) ?? undefined,
			path: short(ref.path, 512) ?? undefined,
			url: short(ref.url, 512) ?? undefined,
		})),
	}
}
