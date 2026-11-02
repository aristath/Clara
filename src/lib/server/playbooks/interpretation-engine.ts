import { GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"
import { playbookFailure, type Failure } from "./definition-engine.ts"
import { playbookQuery } from "./runtime-files/engine.ts"

/** Pure calculations share the existing playbook worker; retries never replay effects. */
export function interpretationCall<T>(op: string, args: unknown[] = []): T {
	const missing: (string | number)[][] = []
	const ancestors = new Set<object>()
	function wire(value: unknown, path: (string | number)[]): unknown {
		if (value === undefined) {
			missing.push(path)
			return null
		}
		if (!value || typeof value !== "object") return value
		if (ancestors.has(value)) throw new Error("Playbook interpretation requires an acyclic value")
		ancestors.add(value)
		const result = Array.isArray(value)
			? value.map((item, i) => wire(item, [...path, i]))
			: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item, [...path, key])]))
		ancestors.delete(value)
		return result
	}
	const request = encodeGoValues({ domain: "interpretation", op, args: wire(args, []), missing })
	const calculate = () => {
		const reply = decodeGoValues(
			playbookQuery<{ value: T; error?: Failure & { syntax?: string }; missing?: (string | number)[][] }>(
				request,
			),
		)
		for (const path of reply.missing ?? []) {
			let parent = reply as Record<string | number, unknown>
			for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
			parent[path[path.length - 1]] = undefined
		}
		if (reply.error) {
			if (reply.error.syntax !== undefined) JSON.parse(reply.error.syntax)
			throw playbookFailure(reply.error)
		}
		return reply.value
	}
	try {
		return calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return calculate()
	}
}
