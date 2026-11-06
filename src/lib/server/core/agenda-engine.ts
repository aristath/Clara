import { request as httpRequest } from "node:http"
import { domainTransport, domainOwnerAddress, domainObservations, type DomainReply } from "./domain-client"
import { encodeGoValues, decodeGoValues } from "./go-values"
import { decodeGoReply, GoTransportError } from "./go-engine"
import { currentUserId } from "./users"

// No process, store, evaluator or uncertain-request replay lives in this adapter.
function request(input: Record<string, unknown>) {
	const { source, agenda } = domainObservations()
	return encodeGoValues({ ...input, source, agenda })
}
function result<T>(reply: DomainReply<T>): T {
	decodeGoValues(reply)
	domainObservations(reply)
	if (reply.error !== undefined) decodeGoReply({ error: reply.error, errno: reply.errno })
	return reply.result
}
interface NativeReply<T> {
	value: T
	error?: string
	errno?: number
}
/** The existing transaction host owns retrying staged automation work. A lost
 * reply must never launch the application callback outside that transaction. */
export function automationApplicationQuery<T>(input: Record<string, unknown>): DomainReply<T> & { causes?: string[] } {
	const reply = domainTransport<DomainReply<T> & { causes?: string[] }>(
		request({ ...input, domain: "automation-application", user: currentUserId() }),
	)
	decodeGoValues(reply)
	domainObservations(reply)
	return reply
}
export function agendaQuery<T>(input: Record<string, unknown>): T {
	for (;;) {
		const reply = domainTransport<DomainReply<NativeReply<T>>>(request({ domain: "agenda", request: input }))
		const value = result(reply)
		if (!reply.next) return decodeGoReply(value)
	}
}
export async function agendaQueryAsync<T>(input: Record<string, unknown>): Promise<T> {
	prepare({ domain: "agenda", request: input })
	for (;;) {
		const reply = await domainTransport.async<DomainReply<NativeReply<T>>>(
			request({ domain: "agenda", request: input }),
		)
		const value = result(reply)
		if (!reply.next) return decodeGoReply(value)
	}
}
// Establish native root observations before yielding the Node caller. Otherwise
// a first write's preparation continuation can be overtaken by a later sync read
// (or deadlock that read while it waits for this caller to resume).
function prepare(input: Record<string, unknown>) {
	result(domainTransport<DomainReply<unknown>>(request({ ...input, prepareOnly: true })))
}
export function calendarOwnerConfig<T>(): T {
	return result(domainTransport<DomainReply<T>>(request({ domain: "calendar", op: "config" })))
}
export function calculationQuery<T>(
	domain: "agenda" | "calendar" | "cooking" | "agenda-tool",
	input: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted()
	if (domain === "agenda" || (domain === "agenda-tool" && !String(input.op).startsWith("cooking_"))) {
		prepare({ domain, ...input })
		return domainTransport
			.async<DomainReply<T>>(request({ domain, ...input }), signal)
			.then((reply) => {
				const value = result(reply)
				return reply.next ? calculationQuery<T>(domain, input, signal) : value
			})
			.catch((error: unknown) => {
				if (signal?.aborted) throw new Error("Calendar operation cancelled")
				throw error
			})
	}
	return new Promise<T>((resolve, reject) => {
		const cookingTool = domain === "agenda-tool" && typeof input.op === "string" && input.op.startsWith("cooking_")
		const cooking = domain === "cooking" || cookingTool
		const payload = cooking
			? {
					operation: cookingTool ? String(input.op).slice("cooking_".length) : input.operation,
					args: input.args,
				}
			: request({ domain, ...input })
		const address = domainOwnerAddress()
		if (cooking) address.path = cookingTool ? "/_clara/cooking/tool" : "/_clara/cooking"
		const client = httpRequest(
			{
				...address,
				method: "POST",
				agent: false,
				signal,
				headers: { "Content-Type": "application/json", "X-Clara-Proxy-Owner": "1" },
			},
			(response) => {
				const chunks: Buffer[] = []
				response.on("data", (data: Buffer) => chunks.push(data))
				response.once("error", reject)
				response.once("end", () => {
					try {
						if (response.statusCode !== 200)
							throw new GoTransportError(
								`Core owner unavailable (${response.statusCode}); request was not replayed`,
							)
						const reply = decodeGoReply<DomainReply<T>>(Buffer.concat(chunks).toString("utf8"))
						const value = result(reply)
						if (reply.next) resolve(calculationQuery<T>(domain, input, signal))
						else resolve(value)
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)))
					}
				})
			},
		)
		client.once("error", (error) =>
			reject(
				signal?.aborted
					? new Error(cooking ? "Cooking operation cancelled" : "Calendar operation cancelled")
					: error,
			),
		)
		client.end(JSON.stringify(payload))
	})
}
export async function agendaCalendarQuery<T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	return decodeGoReply(
		await calculationQuery<NativeReply<T>>("agenda", { request: { ...input, domain: "calendar" } }, signal),
	)
}
