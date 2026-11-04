import { subscribeMeter, shutdownMeter, type AudioLevel } from "../audio/meters"
export type InputLevel = AudioLevel
export function subscribeInputMeter(
	userId: string,
	listener: (level: InputLevel) => void,
	onClose?: () => void,
): () => void {
	return subscribeMeter("input", userId, listener, onClose)
}
export function shutdownInputMeter(): void {
	shutdownMeter("input")
}
