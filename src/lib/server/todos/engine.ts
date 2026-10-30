import { agendaQuery, agendaQueryAsync } from "../core/agenda-engine"
export function todoQuery<T>(request: Record<string, unknown>): T {
	return agendaQuery<T>({ domain: "todos", now: Date.now(), ...request })
}
export function todoQueryAsync<T>(request: Record<string, unknown>): Promise<T> {
	return agendaQueryAsync<T>({ domain: "todos", now: Date.now(), ...request })
}
