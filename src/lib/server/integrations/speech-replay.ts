import { readFile, stat } from "node:fs/promises"
import { SPEECH_RECIPE_MIME, bufferedPcm } from "@clara/shared/speech"
import { getAsset, getAssetPath } from "../chat/assets"
import { error } from "../http-kit"
import { playAudioStream } from "./audio-output"
import { speechAudio } from "./tts"
import type { SpeechGenerationOptions } from "../tools/speech-parameters"
import { chatStore } from "../chat/file-store"
import { requireUnlockedChatSession } from "../chat/sessions"
import { SessionLockedError } from "../chat/privacy"
import {
	isSpeechSettings,
	isSpeechPlayback,
	speechSettings,
	speechInput,
	type SpeechPlayback,
} from "@clara/shared/speech"

export function readChatSpeech(sessionId: unknown, speechId: string): SpeechPlayback {
	if (typeof sessionId !== "string" || !sessionId || sessionId.length > 180) error(400, "A chat session is required")
	try {
		if (!requireUnlockedChatSession(sessionId)) error(404, "Chat not found")
	} catch (err) {
		if (err instanceof SessionLockedError) error(423, "Chat is locked")
		throw err
	}
	for (const message of chatStore().messages(sessionId, { includeStreaming: true })) {
		for (const part of message.content.parts) {
			if (part.type === "audio" && part.assetId === speechId && isSpeechSettings(part.speech) && part.transcript)
				return { text: part.transcript, ...speechSettings(part.speech) }
		}
	}
	error(404, "Speech attachment not found in this chat")
}

export async function readSpeech(id: string): Promise<SpeechPlayback> {
	const asset = getAsset(id),
		path = getAssetPath(id)
	if (!asset || !path) error(404, "Speech attachment not found")
	if (asset.mimeType !== SPEECH_RECIPE_MIME) error(415, "Attachment is not speech data")
	if ((await stat(path)).size > 1024 * 1024) error(413, "Speech data exceeds 1 MiB")
	const speech: unknown = JSON.parse(await readFile(path, "utf8"))
	if (!isSpeechPlayback(speech)) error(422, "Invalid speech data")
	return { text: speech.text, ...speechSettings(speech) }
}

export async function playSpeech(speech: SpeechPlayback, signal?: AbortSignal, options: SpeechGenerationOptions = {}) {
	let metadata: Record<string, unknown> = {}
	await playAudioStream((playbackSignal) => {
		const source = (async function* () {
			const stream = speechAudio({ ...speechInput(speech), ...options }, playbackSignal)
			try {
				for (;;) {
					const item = await stream.next()
					if (item.done) {
						metadata = item.value
						return
					}
					yield item.value
				}
			} finally {
				await stream.return({})
			}
		})()
		return bufferedPcm(source, playbackSignal)
	}, signal)
	return metadata
}
