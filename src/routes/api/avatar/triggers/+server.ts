import { json } from "@sveltejs/kit"
import { avatarRuleOptions } from "$lib/server/avatar/rules"

export async function GET() {
	return json(await avatarRuleOptions())
}
