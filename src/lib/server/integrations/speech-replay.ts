import { readFile, stat } from "node:fs/promises"
import { SPEECH_RECIPE_MIME, bufferedPcm } from "@clara/shared/speech"
import { getAsset, getAssetPath } from "../chat/assets"
import { error } from "../http-kit"
import { playAudioStream } from "./audio-output"
import { prepareSpeech, speechAudio, type SpeechRecipe } from "./tts"

export async function readSpeechRecipe(id: string): Promise<SpeechRecipe> {
	const asset = getAsset(id)
	const path = getAssetPath(id)
	if (!asset || !path) error(404, "Speech attachment not found")
	if (asset.mimeType !== SPEECH_RECIPE_MIME) error(415, "Attachment is not a speech recipe")
	if ((await stat(path)).size > 16 * 1024 * 1024) error(413, "Speech recipe exceeds 16 MiB")
	const recipe = JSON.parse(await readFile(path, "utf8")) as SpeechRecipe
	if (
		recipe.format !== "clara-speech-v1" ||
		!recipe.input ||
		!Number.isInteger(recipe.input.seed) ||
		!recipe.identity?.revision
	)
		error(422, "Invalid speech recipe")
	return recipe
}

export async function verifySpeechRecipe(recipe: SpeechRecipe, signal?: AbortSignal): Promise<void> {
	const current = await prepareSpeech(recipe.input, signal)
	if (
		Object.keys(current.identity).length !== Object.keys(recipe.identity).length ||
		Object.entries(current.identity).some(([key, value]) => recipe.identity[key] !== value)
	)
		error(409, "The saved speech model or engine has changed. This recipe cannot be replayed faithfully.")
}

export async function playSpeechRecipe(recipe: SpeechRecipe, signal?: AbortSignal) {
	await verifySpeechRecipe(recipe, signal)
	let metadata: Record<string, unknown> = {}
	await playAudioStream((playbackSignal) => {
		const source = (async function* () {
			const stream = speechAudio(recipe.input, playbackSignal)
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
