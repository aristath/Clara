import { createHash } from "node:crypto"
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
			.join(",")}}`
	return JSON.stringify(value) ?? "null"
}
/** Generation identity lives with its output asset, not in a completed-job archive. */
export const invocationFingerprint = (args: Record<string, unknown>) =>
	createHash("sha256").update(canonical(args)).digest("hex")
