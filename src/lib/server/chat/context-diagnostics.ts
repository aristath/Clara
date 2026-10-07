import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"
import { errorMessage } from "@clara/shared"
import { userDataDir } from "../core/users"

const MAX_LOG_BYTES = 1_048_576

/** Small, private, rotating metadata log. Never record conversation bodies or media. */
export function recordContextDiagnostic(
	type: string,
	fields: Record<string, string | number | boolean | null | undefined>,
	directory = userDataDir(),
): void {
	try {
		mkdirSync(directory, { recursive: true })
		const path = join(directory, "context-recovery.jsonl")
		if (existsSync(path) && statSync(path).size >= MAX_LOG_BYTES) renameSync(path, `${path}.1`)
		const boundedFields = Object.fromEntries(
			Object.entries(fields).map(([key, value]) => [
				key,
				typeof value === "string" ? value.slice(0, 1_000) : value,
			]),
		)
		appendFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type, ...boundedFields }) + "\n", {
			mode: 0o600,
		})
		chmodSync(path, 0o600)
	} catch (error) {
		// Diagnostic storage must never stop the conversation it is meant to diagnose.
		console.error("Could not persist context diagnostic:", errorMessage(error))
	}
}
