import type { ClaraStatus } from "@clara/shared"
import { getAppHandle } from "$lib/server/core/app-db"

const CLARA_STATUS_KEY = "clara_status"
const DEFAULT_STATUS = "🙂 Ready"
const MAX_STATUS_LENGTH = 120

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
	return status
}

function claraStatusFrom(value: unknown): ClaraStatus {
	if (isRecord(value) && typeof value.text === "string" && typeof value.updatedAt === "number") {
		return {
			text: normalizeStatusText(value.text),
			updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : Date.now(),
		}
	}
	return { text: DEFAULT_STATUS, updatedAt: 0 }
}

function normalizeStatusText(value: string): string {
	const text = value.trim().replace(/\s+/g, " ")
	if (!text) throw new Error("status text is required")
	return text.length > MAX_STATUS_LENGTH ? text.slice(0, MAX_STATUS_LENGTH).trimEnd() : text
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
