import { currentUserId } from "../core/users"
import { emitActivity } from "../observability/activity"

/** Transient metadata-only diagnostics; no independent conversation log on disk. */
export function recordContextDiagnostic(
	type: string,
	fields: Record<string, string | number | boolean | null | undefined>,
): void {
	const bounded = Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 1000) : value]),
	)
	void emitActivity({ type, ...bounded, userId: currentUserId() })
}
