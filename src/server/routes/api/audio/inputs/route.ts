import { audioInputs } from "$lib/server/integrations/audio-input"
import { json } from "$lib/server/http-kit"

export async function GET() {
	return json(await audioInputs())
}
