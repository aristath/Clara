import type { SoundCatalog, SoundPreset } from "@clara/shared"
import { soundCall, soundRequest, saveCatalog } from "./sounds-engine"
export { SoundCatalogPublishedError } from "./sounds-engine"
export function loadSoundCatalog(): Promise<SoundCatalog> {
	return soundRequest("load")
}
export function soundCatalogContext(): string {
	return soundCall("context")
}
export function saveSoundCatalog(input: unknown): Promise<SoundCatalog> {
	return saveCatalog(input)
}
export function previewSoundCatalog(input: unknown, sequence: string): Promise<SoundCatalog> {
	return soundRequest("preview", { value: input, sequence })
}
export function soundRecordingPath(id: string): Promise<string> {
	return soundRequest("recording-path", { id })
}
export function availableSounds(): Promise<{
	sounds: { name: string; description: string; performers: string[]; takes: number }[]
	presets: SoundPreset[]
}> {
	return soundRequest("available")
}
