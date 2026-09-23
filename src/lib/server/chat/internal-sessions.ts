export const AUTONOMY_SESSION_META_PATH = "$.system.kind"
export const AUTONOMY_SESSION_META_VALUE = "autonomy"

export interface AutonomySessionMetadata {
	system: {
		kind: typeof AUTONOMY_SESSION_META_VALUE
		autonomyKind: "generic" | "user"
		ownerUserId: string
	}
}

export function autonomySessionMetadata(
	autonomyKind: "generic" | "user",
	ownerUserId: string,
): AutonomySessionMetadata {
	return {
		system: {
			kind: AUTONOMY_SESSION_META_VALUE,
			autonomyKind,
			ownerUserId,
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
			system?: { kind?: unknown; autonomyKind?: unknown; ownerUserId?: unknown }
		}
		if (
			parsed.system?.kind !== AUTONOMY_SESSION_META_VALUE ||
			(parsed.system.autonomyKind !== "generic" && parsed.system.autonomyKind !== "user") ||
			typeof parsed.system.ownerUserId !== "string"
		) {
			return null
		}
		return parsed as AutonomySessionMetadata
	} catch {
		return null
	}
}
