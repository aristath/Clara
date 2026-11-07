import { PlaybookStorageError } from "./runtime-files/records"
import { GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"
import { playbookFailure, type Failure } from "./definition-engine.ts"
import { playbookQuery } from "./runtime-files/engine.ts"
import { domainObservations, domainTransport, type DomainReply } from "../core/domain-client.ts"

/** Pure calculations share the existing playbook worker; retries never replay effects. */
function interpretationRequest(op: string, args: unknown[]) {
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
	return encodeGoValues({ domain: "interpretation", op, args: wire(args, []), missing })
}
interface Reply<T> {
	definitionSources?: DomainReply<unknown>["definitionSources"]
	value: T
	error?: Failure & { syntax?: string; kind?: string }
	missing?: (string | number)[][]
}
function interpretationResult<T>(reply: Reply<T>, storageErrors = false): T {
	const decoded = decodeGoValues(reply)
	for (const path of decoded.missing ?? []) {
		let parent = decoded as unknown as Record<string | number, unknown>
		for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
		parent[path[path.length - 1]] = undefined
	}
	if (decoded.error) {
		if (decoded.error.syntax !== undefined) JSON.parse(decoded.error.syntax)
		const error = playbookFailure(decoded.error)
		if (storageErrors && decoded.error.kind !== "domain")
			throw new PlaybookStorageError(error.message, { cause: error })
		throw error
	}
	return decoded.value
}
function hashRequest(request: Record<string, unknown>) {
	return { domain: "playbook-definition-hash", request, definitionSources: domainObservations().definitionSources }
}
function retainHashSources<T>(reply: Reply<T>): Reply<T> {
	domainObservations({ definitionSources: reply.definitionSources })
	return reply
}

export function interpretationCall<T>(op: string, args: unknown[] = []): T {
	const request = interpretationRequest(op, args)
	const calculate = () =>
		interpretationResult(
			op === "hash"
				? retainHashSources(domainTransport<Reply<T>>(hashRequest(request)))
				: playbookQuery<Reply<T>>(request),
		)

	try {
		return calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return calculate()
	}
}

export async function interpretationCallAsync<T>(op: string, args: unknown[] = []): Promise<T> {
	const request = interpretationRequest(op, args)
	const calculate = async () =>
		interpretationResult(
			op === "hash"
				? retainHashSources(await domainTransport.async<Reply<T>>(hashRequest(request)))
				: await playbookQuery.async<Reply<T>>(request),
			true,
		)
	try {
		return await calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return calculate()
	}
}
