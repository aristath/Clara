import { audioCall } from "../audio/engine"
import { domainQueryAsync } from "../core/domain-client"

/** Remaining M5.6 consumers observe the existing native owner. */
export function isAudioPlaybackActive(): boolean {
	return audioCall<{ playback: boolean }>("state").playback
}
export async function playAudioFile(path: string, signal?: AbortSignal): Promise<void> {
	const reply = await domainQueryAsync(
		{
			domain: "audio-application",
			op: "audio-playback",
			request: { op: "play-file", path },
		},
		undefined,
		signal,
	)
	if (reply.error) throw new Error(reply.error)
}
