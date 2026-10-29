import { validTopicName } from "../autonomy/topics.ts"
import { TOOL_PERMISSION_PROFILE_IDS } from "@clara/shared"
import type { ToolPermissionProfileId } from "$lib/types/settings"

export const AUTONOMY_SESSION_META_PATH = "$.system.kind"
export const AUTONOMY_SESSION_META_VALUE = "autonomy"
export const WORKER_SESSION_META_VALUE = "worker"

export interface WorkerSessionMetadata {
	system: {
		kind: "worker"
		jobId: string
		iteration?: number
		ownerUserId: string
		parentSessionId?: string
		agent?: string
		systemPrompt?: string
		profile?: ToolPermissionProfileId
		workspace?: string
	}
	/** Worker-specific selection; omission uses the lowest configured level. */
	reasoning_effort?: string
	listening_mode: "disabled"
}
export function parseWorkerSessionMetadata(meta: string | null | undefined): WorkerSessionMetadata | null {
	if (!meta) return null
	try {
		const value = JSON.parse(meta) as WorkerSessionMetadata
		if (
			value.system?.kind !== "worker" ||
			typeof value.system.jobId !== "string" ||
			typeof value.system.ownerUserId !== "string"
		)
			return null
		if (value.reasoning_effort !== undefined && typeof value.reasoning_effort !== "string") return null
		for (const key of ["parentSessionId", "agent", "systemPrompt", "workspace"] as const) {
			if (value.system[key] !== undefined && typeof value.system[key] !== "string") return null
		}
		if (
			value.system.iteration !== undefined &&
			(!Number.isSafeInteger(value.system.iteration) || value.system.iteration < 0)
		)
			return null
		if (value.system.profile !== undefined && !TOOL_PERMISSION_PROFILE_IDS.includes(value.system.profile))
			return null
		return value
	} catch {
		return null
	}
}
export function isInternalSessionMetadata(meta: string | null | undefined): boolean {
	return isAutonomySessionMetadata(meta) || parseWorkerSessionMetadata(meta) !== null || isInnerThoughtMetadata(meta)
}

export function isInnerThoughtMetadata(meta: string | null | undefined): boolean {
	try {
		const value = JSON.parse(meta ?? "{}") as { system?: { kind?: unknown; ownerUserId?: unknown } }
		return value.system?.kind === "inner_thought" && value.system.ownerUserId === "clara"
	} catch {
		return false
	}
}

export interface AutonomySessionMetadata {
	system: {
		kind: typeof AUTONOMY_SESSION_META_VALUE
		autonomyKind: "generic" | "user"
		ownerUserId: string
		topic?: string
	}
}

export function autonomySessionMetadata(
	autonomyKind: "generic" | "user",
	ownerUserId: string,
	topic?: string,
): AutonomySessionMetadata {
	if (topic !== undefined && (autonomyKind !== "generic" || !validTopicName(topic)))
		throw new Error("Subconscious topics belong to generic autonomy and use Markdown filenames")
	return {
		system: {
			kind: AUTONOMY_SESSION_META_VALUE,
			autonomyKind,
			ownerUserId,
			...(topic === undefined ? {} : { topic }),
		},
	}
}

export function isAutonomySessionMetadata(meta: string | null | undefined): boolean {
	return parseAutonomySessionMetadata(meta) !== null
}

export function parseAutonomySessionMetadata(meta: string | null | undefined): AutonomySessionMetadata | null {
	if (!meta) return null
	try {
		const parsed = JSON.parse(meta) as {
			system?: { kind?: unknown; autonomyKind?: unknown; ownerUserId?: unknown; topic?: unknown }
		}
		if (
			parsed.system?.kind !== AUTONOMY_SESSION_META_VALUE ||
			(parsed.system.autonomyKind !== "generic" && parsed.system.autonomyKind !== "user") ||
			typeof parsed.system.ownerUserId !== "string" ||
			(parsed.system.topic !== undefined &&
				(parsed.system.autonomyKind !== "generic" || !validTopicName(parsed.system.topic)))
		) {
			return null
		}
		return parsed as AutonomySessionMetadata
	} catch {
		return null
	}
}
