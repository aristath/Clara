import {
	coreSoul,
	isolateSoulDefinition,
	soulView,
	soulVoiceModes,
	subconsciousModule,
	isSubconsciousModule,
	SOUL_CORE,
	SOUL_MODULE_NAME,
	SOUL_MODES,
	type SoulDefinition,
	type SoulVoice,
	type SoulView,
} from "@clara/shared"
import type { IdentityVersion } from "../core/identity"

/** Apply logical edits only within the trusted caller's voice; never accept a voice from model arguments. */
export function proposedSoul(
	original: IdentityVersion | null,
	args: Record<string, unknown>,
	voice: SoulVoice = "front",
): SoulDefinition {
	const current = isolateSoulDefinition(original?.soulDefinition ?? coreSoul(original?.content ?? ""))
	const view = soulView(current, voice)
	if (args.content !== undefined) {
		if (args.modules !== undefined || args.compositions !== undefined)
			throw new Error("Use modules/compositions or content, not both. Read soul-modules.md.")
		if (typeof args.content !== "string") throw new Error("content must be text")
		if (Object.keys(view.modules).length !== 1)
			throw new Error(
				"This SOUL has multiple modules. Propose changes with modules and/or compositions; read_identity can list or read modules if needed.",
			)
		args = { modules: { [SOUL_CORE]: args.content } }
	}
	if (args.modules === undefined && args.compositions === undefined)
		throw new Error("Provide modules and/or compositions. Omitted modules and context lists stay unchanged.")
	const physical = (name: string): string => {
		if (!SOUL_MODULE_NAME.test(name) || isSubconsciousModule(name))
			throw new Error(
				`Use your logical SOUL-NAME.md filenames from read_identity; ${name} is not an editable logical name`,
			)
		return voice === "subconscious" ? subconsciousModule(name) : name
	}
	const modules = { ...current.modules }
	if (args.modules !== undefined) {
		if (!args.modules || typeof args.modules !== "object" || Array.isArray(args.modules))
			throw new Error("modules must map SOUL-NAME.md filenames to complete text, or null to remove a module")
		for (const [name, content] of Object.entries(args.modules)) {
			const target = physical(name)
			if (content === null) {
				if (!Object.hasOwn(modules, target)) throw new Error(`Cannot remove missing module ${name}`)
				delete modules[target]
			} else if (typeof content === "string") modules[target] = content
			else throw new Error(`Module ${name} must contain complete text, or null to remove it`)
		}
	}
	const compositions = { ...current.compositions }
	if (args.compositions !== undefined) {
		if (!args.compositions || typeof args.compositions !== "object" || Array.isArray(args.compositions))
			throw new Error(
				"compositions must map your available context names to ordered logical module filename lists",
			)
		for (const [mode, names] of Object.entries(args.compositions)) {
			if (!soulVoiceModes(voice).includes(mode as keyof typeof compositions))
				throw new Error(`You can only edit your own compositions: ${soulVoiceModes(voice).join(", ")}`)
			if (!Array.isArray(names) || names.some((name) => typeof name !== "string"))
				throw new Error(`${mode} must list existing module filenames in order`)
			compositions[mode as keyof typeof compositions] = names.map(physical)
		}
	}
	// Strictly check the already separated result: never migrate a removed private CORE from foreground text.
	if (!Object.hasOwn(modules, subconsciousModule(SOUL_CORE))) throw new Error("SOUL-CORE.md cannot be removed")
	for (const mode of SOUL_MODES)
		if (compositions[mode].some((name) => isSubconsciousModule(name) !== (mode !== "chat")))
			throw new Error("A composition can only reference its own voice's modules")
	return isolateSoulDefinition({ modules, compositions })
}

export function soulChanges(current: SoulView, proposed: SoulView): string {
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
