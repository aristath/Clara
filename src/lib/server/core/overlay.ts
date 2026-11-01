import { join } from "node:path"
import { homedir } from "node:os"

export const OVERLAY_DIR = join(homedir(), ".clara")

type NamedRecord = Record<string, unknown> & { name: string }

function isNamedRecord(value: unknown): value is NamedRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as { name?: unknown }).name === "string"
	)
}

/**
 * Merge two objects recursively. Arrays are replaced by default,
 * except `mcpServers` which is merged by `name` field.
 */
export function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base }
	for (const key of Object.keys(override)) {
		const overrideVal = override[key]
		const baseVal = result[key]
		if (overrideVal === undefined) continue

		// Special case: mcpServers — merge by name
		if (key === "mcpServers" && Array.isArray(overrideVal) && Array.isArray(baseVal)) {
			const merged: unknown[] = [...(baseVal as unknown[])]
			for (const server of overrideVal as unknown[]) {
				if (!isNamedRecord(server)) continue
				const idx = merged.findIndex((item) => isNamedRecord(item) && item.name === server.name)
				if (idx >= 0) {
					merged[idx] = { ...(merged[idx] as NamedRecord), ...server }
				} else {
					merged.push(server)
				}
			}
			result[key] = merged
			continue
		}

		// Deep merge objects
		if (
			typeof overrideVal === "object" &&
			overrideVal !== null &&
			!Array.isArray(overrideVal) &&
			typeof baseVal === "object" &&
			baseVal !== null &&
			!Array.isArray(baseVal)
		) {
			result[key] = deepMerge(baseVal as Record<string, unknown>, overrideVal as Record<string, unknown>)
		} else {
			// Everything else: override replaces
			result[key] = overrideVal
		}
	}
	return result
}
