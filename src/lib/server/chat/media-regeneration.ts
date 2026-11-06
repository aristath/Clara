import { mediaQuery } from "./media-engine"
import type { MediaProvenance } from "./media-records"

/** Resolve frozen inputs with the shared owner; execution remains with M4. */
export function mediaRegenerationInput(
	mime: string,
	provenance: MediaProvenance | null,
): { name: "generate_image" | "edit_image" | "generate_video"; args: Record<string, unknown> } {
	return mediaQuery({ op: "regeneration-input", mimeType: mime, provenance })
}
export function canRegenerateMedia(mime: string, provenance: MediaProvenance | null): boolean {
	return mediaQuery({ op: "can-regenerate", mimeType: mime, provenance })
}
