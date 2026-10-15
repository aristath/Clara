import { emitActivity } from "$lib/server/observability/activity"
import type { ClaraStatus } from "@clara/shared"
import { CLARA_DIR } from "../core/paths"
import { publishSyncAvailable } from "../sync/change-signal"
import { readStatusRecord, StatusPublishedError, writeStatusRecord } from "./record"

let observed: ClaraStatus | undefined

export function readClaraStatus(): ClaraStatus {
	const status = readStatusRecord(CLARA_DIR)
	// External edits become visible to connected clients when the API or sync reads them.
	if (observed && (status.text !== observed.text || status.updatedAt !== observed.updatedAt))
		publishStatus(status, true)
	else observed = { ...status }
	return status
}

export function setClaraStatus(text: string, now = Date.now()): ClaraStatus {
	const status: ClaraStatus = {
		text: normalizeStatusText(text),
		updatedAt: now,
	}
	try {
		writeStatusRecord(CLARA_DIR, status)
	} catch (error) {
		if (error instanceof StatusPublishedError) publishStatus(status)
		throw error
	}
	publishStatus(status)
	return status
}

function publishStatus(status: ClaraStatus, external = false): void {
	observed = { ...status }
	emitActivity({ type: "status.updated", scope: "status", status })
	publishSyncAvailable(null, "status", external ? null : undefined)
}

function normalizeStatusText(value: string): string {
	const text = value.trim()
	if (!text) throw new Error("status text is required")
	return text
}
