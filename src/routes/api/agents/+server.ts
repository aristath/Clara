import { json } from "@sveltejs/kit"
import { listAgents } from "$lib/server/agents"

export async function GET() {
	return json(await listAgents())
}
