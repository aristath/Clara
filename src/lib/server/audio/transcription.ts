import { inspectWorkspaceFile } from "../files/workspace"
import { recognitionStatus, type RecognitionOptions } from "../integrations/asr"
import type { AudioTranscript } from "./types"
import { audioRequest } from "./engine"

export async function transcribeAudio(
	input: { audioPath?: string; assetId?: string },
	options: RecognitionOptions = {},
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	if (Boolean(input.audioPath?.trim()) === Boolean(input.assetId?.trim()))
		throw new Error("Supply exactly one of audio_path or asset_id")
	signal?.throwIfAborted()
	let path: string, mimeType: string
	if (input.assetId) {
		const { getAsset, getAssetPath } = await import("../chat/assets")
		const asset = getAsset(input.assetId),
			localPath = getAssetPath(input.assetId)
		if (!asset || !localPath) throw new Error("Audio asset is unavailable")
		path = localPath
		mimeType = asset.mimeType
	} else {
		const file = await inspectWorkspaceFile(input.audioPath!)
		path = file.absolutePath
		mimeType = file.mimeType
	}
	if (!mimeType.startsWith("audio/")) throw new Error("Source must be an audio file")
	signal?.throwIfAborted()
	try {
		return await audioRequest<AudioTranscript>("transcribe-file", { path, options }, signal)
	} catch (error) {
		if (signal?.aborted) throw new Error("Audio transcription cancelled", { cause: error })
		throw error
	}
}

export async function audioTranscriptionStatus() {
	try {
		return await recognitionStatus()
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) }
	}
}
