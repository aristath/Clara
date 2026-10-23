import { afterEach, expect, it } from "vitest"
import { cpSync, mkdtempSync, rmSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultToolPermissions, isToolAllowed } from "@clara/shared"
import { createRunToolExposure } from "../chat/tool-exposure"
import { loadShortcodeSnapshot } from "../shortcodes/snapshot"
import { ShortcodeStore } from "../shortcodes/store"
import { assertInnerPlaybookAllowed } from "./playbook-policy"
import { folderToPlaybookDefinition } from "../playbooks/loader"
import { appRoot } from "../core/app-root"
import type { ToolPermissionScope } from "../tools/permissions"
import { callBuiltinTool } from "../tools/registry"
const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
function scope(profile: "inner_thought" | "inner_autonomy"): ToolPermissionScope {
	return { profile, settings: { toolPermissions: defaultToolPermissions() } }
}
function exposure(permissionScope: ToolPermissionScope) {
	return createRunToolExposure({
		toolContext: { profile: permissionScope.profile },
		permissionScope,
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
	})
}
it.each(["inner_thought", "inner_autonomy"] as const)(
	"hides blocked native names, schemas, discovery matches and guessed execution for %s",
	async (profile) => {
		const s = scope(profile),
			tools = exposure(s)
		const names = tools.availableDefinitions!().flatMap((d) => (d.type === "function" ? [d.function.name] : []))
		expect(names).toContain("read_file")
		expect(names).toContain("list_directory")
		expect(names).toContain("memory_record")
		for (const name of ["run_shell", "write_file", "generate_speech", "shortcode_recipes"]) {
			expect(names).not.toContain(name)
			const search = await tools.execute("tools_list", {
				group: (
					{
						run_shell: "shell",
						write_file: "files",
						generate_speech: "voice",
						shortcode_recipes: "shortcodes",
					} as Record<string, string>
				)[name],
			})
			expect(JSON.stringify(search)).not.toContain(`"name":"${name}"`)
			await expect(tools.execute(name, {})).rejects.toThrow()
			await expect(callBuiltinTool(name, {}, { profile })).rejects.toThrow("denied")
		}
	},
)
it("permits images only in self-directed time and never shows disallowed elements or their correction tools", () => {
	const recipes = new ShortcodeStore(join(appRoot(), "data", "shortcodes"))
	for (const profile of ["inner_thought", "inner_autonomy"] as const) {
		const s = scope(profile),
			tools = exposure(s)
		const snapshot = loadShortcodeSnapshot(tools.availableDefinitions!(), recipes, s)
		const names = snapshot.recipes.map((r) => r.recipe.name)
		expect(names).not.toContain("speak")
		expect(names).not.toContain("inner-thought")
		expect(names.includes("image")).toBe(profile === "inner_autonomy")
		expect(names.includes("rest")).toBe(profile === "inner_autonomy")
		expect(names.includes("bring-forward")).toBe(profile === "inner_thought")
		tools.setInlineActions!(snapshot.recipes)
		expect(tools.inlineActionCorrection!("speak")).toBeUndefined()
	}
})
it("honors element-specific blacklist overrides", () => {
	const s = scope("inner_autonomy")
	s.settings.toolPermissions!.profiles.inner_autonomy!.shortcodes!.image = "deny"
	const tools = exposure(s)
	const result = loadShortcodeSnapshot(
		tools.availableDefinitions!(),
		new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
		s,
	)
	expect(result.recipes.map((r) => r.recipe.name)).not.toContain("image")
	expect(isToolAllowed(s.settings, s.profile, "generate_image")).toBe(true)
})
it("allows shipped media internals but rejects denied dependencies, changed executable code and arbitrary script playbooks", () => {
	const original = join(appRoot(), "data", "playbooks", "generate-clara-image")
	const directory = mkdtempSync(join(tmpdir(), "clara-backend-"))
	directories.push(directory)
	cpSync(original, directory, { recursive: true })
	const backend = folderToPlaybookDefinition(directory, "generate-clara-image")
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_autonomy"))).not.toThrow()
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_thought"))).toThrow("denied")
	expect(() => assertInnerPlaybookAllowed({ ...backend, id: "arbitrary" }, scope("inner_autonomy"))).toThrow(
		"Arbitrary",
	)
	appendFileSync(join(directory, "playbook.js"), "\n// changed\n")
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_autonomy"))).toThrow("differs")
})
