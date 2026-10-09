import { emitActivity } from "$lib/server/observability/activity"
import type { ClaraStatus } from "@clara/shared"
import { getAppHandle } from "$lib/server/core/app-db"

const CLARA_STATUS_KEY = "clara_status"

export function readClaraStatus(): ClaraStatus {
	const stored = getAppHandle().getAppSetting<unknown>(CLARA_STATUS_KEY)
	return claraStatusFrom(stored)
}

export function setClaraStatus(text: string, now = Date.now()): ClaraStatus {
	const status: ClaraStatus = {
		text: normalizeStatusText(text),
		updatedAt: now,
	}
	getAppHandle().setAppSetting(CLARA_STATUS_KEY, status, now)
	emitActivity({ type: "status.updated", scope: "status", status })
	return status
}

function claraStatusFrom(value: unknown): ClaraStatus {
	if (isRecord(value) && typeof value.text === "string" && typeof value.updatedAt === "number") {
		return {
			text: value.text,
			updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now(),
		}
	}
	return { text: "", updatedAt: 0 }
}

function normalizeStatusText(value: string): string {
	const text = value.trim()
	if (!text) throw new Error("status text is required")
	return text
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
