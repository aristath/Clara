import { agendaQuery, agendaQueryAsync } from "../core/agenda-engine"
export function eventQuery<T>(request: Record<string, unknown>): T {
	return agendaQuery<T>({ domain: "events", ...request })
}
export function eventQueryAsync<T>(request: Record<string, unknown>): Promise<T> {
	return agendaQueryAsync<T>({ domain: "events", ...request })
}
