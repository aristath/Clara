import type { RequestEvent } from "$lib/server/http-kit"
import { currentUserId } from "$lib/server/core/users"
import { audioLevelStream } from "$lib/server/audio/level-stream"
import { subscribeInputMeter } from "$lib/server/integrations/input-meter"

export function GET({ request }: RequestEvent): Response {
	return audioLevelStream(request, currentUserId(), subscribeInputMeter)
}
