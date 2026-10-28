import { execFile } from "node:child_process"
import { resolve as resolvePath } from "node:path"
import { inspectWorkspaceFile } from "../files/workspace"
import { recognitionStatus, recognitionLanguageCode, type RecognitionOptions } from "../integrations/asr"
import type { AudioTranscript } from "./types"
import { audioConfig, audioConfigPath } from "./config"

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
	return new Promise((resolve, reject) => {
		const child = execFile(
			resolvePath(".bin/audio-transcribe"),
			[audioConfigPath],
			{ maxBuffer: audioConfig().limits.maxResponseBytes },
			(error, stdout, stderr) => {
				signal?.removeEventListener("abort", abort)
				if (signal?.aborted) {
					reject(new Error("Audio transcription cancelled"))
					return
				}
				if (error) {
					reject(new Error(stderr.trim() || error.message))
					return
				}
				try {
					const result = JSON.parse(stdout) as AudioTranscript
					resolve({ ...result, language: recognitionLanguageCode(result.language) })
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)))
				}
			},
		)
		const abort = () => {
			child.kill("SIGTERM")
		}
		signal?.addEventListener("abort", abort, { once: true })
		if (signal?.aborted) abort()
		child.stdin?.on("error", reject)
		child.stdin?.end(
			JSON.stringify({
				path,
				options,
			}),
		)
	})
}

export async function audioTranscriptionStatus() {
	try {
		return await recognitionStatus()
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) }
	}
}
