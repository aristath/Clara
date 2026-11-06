import { domainQuery } from "../core/domain-client.ts"
import { restoreUndefined } from "../core/go-values.ts"

/** Native schema preparation; the execution host only preserves JS-only values. */
export function normalizeToolArguments(args: Record<string, unknown>, schema: unknown): Record<string, unknown> {
	const reply = domainQuery<Record<string, unknown>>({ domain: "tool-registry", op: "normalize", args, schema })
	if (reply.error !== undefined) throw new Error(reply.error)
	return restoreUndefined(args, reply.result) as Record<string, unknown>
}

function normalize(value: unknown, type: string): unknown {
	return normalizeToolArguments({ value }, { type: "object", properties: { value: { type } } }).value
}
export function normalizeNumber(value: unknown): unknown {
	return normalize(value, "number")
}
export function normalizeBoolean(value: unknown): unknown {
	return normalize(value, "boolean")
}
