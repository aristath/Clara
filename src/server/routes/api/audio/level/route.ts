import type { RequestEvent } from "$lib/server/http-kit"
import { currentUserId } from "$lib/server/core/users"
import { subscribePlaybackMeter } from "$lib/server/integrations/playback-meter"
import { audioLevelStream } from "$lib/server/audio/level-stream"

export function GET({ request }: RequestEvent): Response {
	return audioLevelStream(request, currentUserId(), subscribePlaybackMeter)
}
