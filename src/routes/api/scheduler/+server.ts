import { json } from "@sveltejs/kit"
import { readSchedulerSnapshot } from "$lib/server/scheduler-observability"

export function GET() {
	return json(readSchedulerSnapshot())
}
