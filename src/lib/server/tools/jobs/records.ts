import type { JobRecord } from "./model.ts"

export class JobStorageError extends Error {}

export const object = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value)
export const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
export const jobId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(value)
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string")
export function parseJob(value: unknown): JobRecord {
	if (
		!object(value) ||
		!jobId(value.id) ||
		!integer(value.revision) ||
		!integer(value.order) ||
		value.order < 1 ||
		typeof value.callKey !== "string" ||
		typeof value.callId !== "string" ||
		typeof value.name !== "string" ||
		!object(value.owner) ||
		typeof value.owner.userId !== "string" ||
		typeof value.owner.runId !== "string" ||
		typeof value.owner.workspace !== "string" ||
		!strings(value.resources) ||
		!strings(value.dependencies) ||
		!value.dependencies.every(jobId) ||
		!["queued", "running", "pending", "succeeded", "failed", "cancelled", "unknown"].includes(
			value.status as string,
		) ||
		!Array.isArray(value.external) ||
		!value.external.every((v) => object(v) && typeof v.kind === "string" && typeof v.id === "string") ||
		!integer(value.createdAt) ||
		!integer(value.updatedAt) ||
		!(value.deliveredAt === null || integer(value.deliveredAt)) ||
		!(value.resultRevision === null || integer(value.resultRevision)) ||
		!object(value.summary) ||
		typeof value.summary.argumentsPreview !== "string" ||
		!strings(value.summary.assetIds) ||
		!Array.isArray(value.summary.artifacts) ||
		!(value.callOutcomeIds === undefined || (strings(value.callOutcomeIds) && value.callOutcomeIds.every(jobId))) ||
		!(value.cancelRequested === undefined || typeof value.cancelRequested === "boolean") ||
		!["outcomePreview", "filename", "path"].every(
			(key) =>
				value.summary &&
				object(value.summary) &&
				(value.summary[key] === null || typeof value.summary[key] === "string"),
		) ||
		!(value.summary.ok === null || typeof value.summary.ok === "boolean") ||
		!(
			value.event === null ||
			(object(value.event) &&
				integer(value.event.id) &&
				value.event.jobId === value.id &&
				typeof value.event.sessionId === "string" &&
				["failure", "resume"].includes(value.event.kind as string) &&
				["queued", "running", "done"].includes(value.event.status as string) &&
				integer(value.event.attempts) &&
				integer(value.event.createdAt) &&
				integer(value.event.nextAttemptAt) &&
				(value.event.runId === null || typeof value.event.runId === "string"))
		)
	)
		throw new Error("Invalid tool job record")
	// Old stored jobs may carry a mode. It no longer controls execution or delivery.
	const { mode: _legacyMode, ...record } = value
	return structuredClone(record as unknown as JobRecord)
}
export interface Payload {
	revision: number
	value: unknown
}
export function parsePayload(value: unknown): Payload {
	if (!object(value) || !integer(value.revision) || !("value" in value)) throw new Error("Invalid tool job payload")
	return value as unknown as Payload
}
