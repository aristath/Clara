import type { VoiceListenerStatus } from "@clara/shared"

export function voiceStatusLabel(status: VoiceListenerStatus | null): string | null {
	if (!status || status.phase === "disabled") return null
	if (status.error) return status.error
	if (status.warning) return status.warning
	switch (status.phase) {
		case "starting":
			return "Starting microphone…"
		case "listening":
			return status.mode === "always-on" ? "Listening" : "Listening for wake word"
		case "recording":
			return status.wakeDetected ? "Wake word detected · Listening" : "Listening · Transcribing"
		case "transcribing":
			return status.wakeDetected ? "Wake word detected · Finishing transcript" : "Finishing transcript…"
		case "paused":
			return "Listening paused"
		case "error":
			return "Microphone unavailable"
	}
}

export function voicePreview(status: VoiceListenerStatus | null): string {
	return status && ["recording", "transcribing", "error"].includes(status.phase) ? status.partial : ""
}
