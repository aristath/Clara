import { agendaQuery, agendaQueryAsync } from "../core/agenda-engine"
interface Reply<T> {
	value: T
	settled: string[]
	error?: { message: string; code: string; causes: string[] }
}
function result<T>(reply: Reply<T>, settled?: (ids: string[]) => void): T {
	settled?.(reply.settled)
	if (reply.error) {
		let cause: Error | undefined
		for (const message of [...reply.error.causes].reverse()) cause = new Error(message, { cause })
		throw Object.assign(new Error(reply.error.message, { cause }), { code: reply.error.code })
	}
	return reply.value
}
export function automationQuery<T>(request: Record<string, unknown>, settled?: (ids: string[]) => void): T {
	return result(agendaQuery<Reply<T>>({ domain: "automations", ...request }), settled)
}
export async function automationQueryAsync<T>(
	request: Record<string, unknown>,
	settled?: (ids: string[]) => void,
): Promise<T> {
	return result(await agendaQueryAsync<Reply<T>>({ domain: "automations", ...request }), settled)
}
