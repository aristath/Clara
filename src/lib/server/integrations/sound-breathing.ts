import type { SoundCatalog } from "@clara/shared"
import type { BreathingPreset } from "./breathing-output"
import { soundPreparation, soundDefault } from "./sounds-engine"
export function prepareSoundLoop(
	name: string,
	catalog: SoundCatalog,
	includeDisabled = false,
	signal?: AbortSignal,
): Promise<{ preset: BreathingPreset; path: string; sequence: true }> {
	return soundPreparation("loop", { name, catalog, includeDisabled }, signal)
}
export function getDefaultBreathingPreset(
	filename: string,
): Promise<{ preset: BreathingPreset; path: string; sequence?: boolean }> {
	return soundDefault(filename)
}
