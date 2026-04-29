import { json } from "@sveltejs/kit"
import { checkLLMHealth } from "$lib/server/llm"

export async function GET() {
	const llm = await checkLLMHealth()
	return json({ llm })
}
