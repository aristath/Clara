import { coreSoul, isCoreOnlySoul, SOUL_MODES, validateSoulDefinition, type SoulDefinition } from "@clara/shared"
import type { IdentityVersion } from "../core/identity"

/** Apply only the author's requested edits; MAGI reviews the complete resulting identity. */
export function proposedSoul(original: IdentityVersion | null, args: Record<string, unknown>): SoulDefinition {
	const current = original?.soulDefinition ?? coreSoul(original?.content ?? "")
	if (args.content !== undefined) {
		if (args.modules !== undefined || args.compositions !== undefined)
			throw new Error("Use modules/compositions or content, not both. Read soul-modules.md.")
		if (typeof args.content !== "string") throw new Error("content must be text")
		if (!isCoreOnlySoul(current))
			throw new Error(
				"This SOUL has multiple modules. Read it with read_identity, then propose modules/compositions.",
			)
		return coreSoul(args.content)
	}
	if (args.modules === undefined && args.compositions === undefined)
		throw new Error("Provide modules and/or compositions. Omitted modules and context lists stay unchanged.")
	const modules = { ...current.modules }
	if (args.modules !== undefined) {
		if (!args.modules || typeof args.modules !== "object" || Array.isArray(args.modules))
			throw new Error("modules must map SOUL-NAME.md filenames to complete text, or null to remove a module")
		for (const [name, content] of Object.entries(args.modules)) {
			if (content === null) {
				if (!Object.hasOwn(modules, name)) throw new Error(`Cannot remove missing module ${name}`)
				delete modules[name]
			} else if (typeof content === "string") {
				Object.defineProperty(modules, name, {
					value: content,
					enumerable: true,
					configurable: true,
					writable: true,
				})
			} else throw new Error(`Module ${name} must contain complete text, or null to remove it`)
		}
	}
	if (
		args.compositions !== undefined &&
		(!args.compositions || typeof args.compositions !== "object" || Array.isArray(args.compositions))
	)
		throw new Error("compositions must map chat, subconscious and/or autonomy to ordered module filename lists")
	return validateSoulDefinition({
		modules,
		compositions: { ...current.compositions, ...(args.compositions ?? {}) },
	})
}

export function soulChanges(current: SoulDefinition, proposed: SoulDefinition): string {
	const added = Object.keys(proposed.modules).filter((name) => !Object.hasOwn(current.modules, name))
	const removed = Object.keys(current.modules).filter((name) => !Object.hasOwn(proposed.modules, name))
	const edited = Object.keys(proposed.modules).filter(
		(name) => Object.hasOwn(current.modules, name) && current.modules[name] !== proposed.modules[name],
	)
	return [
		`Added modules: ${added.join(", ") || "none"}`,
		`Removed modules: ${removed.join(", ") || "none"}`,
		`Edited modules: ${edited.join(", ") || "none"}`,
		...SOUL_MODES.filter(
			(mode) => JSON.stringify(current.compositions[mode]) !== JSON.stringify(proposed.compositions[mode]),
		).map(
			(mode) =>
				`${mode} composition: ${JSON.stringify(current.compositions[mode])} -> ${JSON.stringify(proposed.compositions[mode])}`,
		),
	].join("\n")
}
