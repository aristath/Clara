import { json } from "$lib/server/http-kit"
import { calendarSyncStatus, runCalendarSync } from "$lib/server/calendar/sync"

export function GET() {
	return json(calendarSyncStatus())
}
export async function POST() {
	return json(await runCalendarSync())
}
