import type { SoulDefinition, SoulMode } from "./types.js"
export declare const SOUL_MODES: readonly SoulMode[]
export declare const SOUL_CORE = "SOUL-CORE.md"
export declare const SOUL_SUBCONSCIOUS_CORE = "SOUL-CORE-SUBCONSCIOUS.md"
export type SoulVoice = "front" | "subconscious"
export interface SoulView {
	modules: Record<string, string>
	compositions: Partial<Record<SoulMode, string[]>>
}
export declare const isSubconsciousModule: (name: string) => boolean
export declare const SOUL_MODULE_NAME: RegExp
export declare function coreSoul(content: string): SoulDefinition
/** Validate references before reading paths or publishing any part of a composition. */
/** No trimming, headings or substitutions: module bodies are authored by Clara. */
export declare function composeSoul(definition: SoulDefinition, mode?: SoulMode): string
/** Logical authoring view: neither voice receives the other's files or ordering lists. */

export declare class SoulValidationError extends Error {
	readonly status: number
	readonly body: { message: string }
}
