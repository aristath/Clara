import { calendarOwnerConfig, calculationQuery } from "../core/agenda-engine"

interface CalendarConfig {
	sync?: import("../calendar/sync").CalendarSyncConfig
	timeZone: string
	maxRequestBytes: number
	maxResponseBytes: number
	pageSize: number
}
export function calendarConfig(): CalendarConfig {
	return calendarOwnerConfig<CalendarConfig>()
}
export function calendarQuery<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	return calculationQuery<T>("calendar", { request }, signal)
}
