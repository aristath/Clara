import { json } from "$lib/server/http-kit"
import { avatarRuleOptions } from "$lib/server/avatar/rules"

export async function GET() {
	return json(await avatarRuleOptions())
}
