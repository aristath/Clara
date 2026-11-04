import { subscribeMeter, shutdownMeter, type AudioLevel } from "../audio/meters"
export type PlaybackLevel = AudioLevel
export function subscribePlaybackMeter(
	userId: string,
	listener: (level: PlaybackLevel) => void,
	onClose?: () => void,
): () => void {
	return subscribeMeter("output", userId, listener, onClose)
}
export function shutdownPlaybackMeter(): void {
	shutdownMeter("output")
}
