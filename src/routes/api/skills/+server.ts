import { json } from "@sveltejs/kit"
import { listSkills } from "$lib/server/skills"

export async function GET() {
	return json(await listSkills())
}
