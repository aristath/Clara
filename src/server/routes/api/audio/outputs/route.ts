import { audioOutputs } from "$lib/server/integrations/audio-output"
import { json } from "$lib/server/http-kit"

export async function GET() {
	return json(await audioOutputs())
}
