import { domainQueryAsync } from "../core/domain-client"
import type { SpeechInput } from "@clara/shared/speech"
export type { SpeechInput } from "@clara/shared/speech"

/** The remaining display application supplies data; Go owns accepted audio work. */
export async function prepareSpeech(input: SpeechInput, signal?: AbortSignal): Promise<SpeechInput> {
	const reply = await domainQueryAsync<SpeechInput>(
		{ domain: "audio-application", op: "speech-prepare", input },
		undefined,
		signal,
	)
	if (reply.error) throw new Error(reply.error)
	return reply.result
}
