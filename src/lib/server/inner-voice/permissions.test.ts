import { afterEach, expect, it } from "vitest"
import { cpSync, mkdtempSync, rmSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defaultToolPermissions, isToolAllowed } from "@clara/shared"
import { createRunToolExposure } from "../chat/tool-exposure"
import { loadShortcodeSnapshot } from "../shortcodes/snapshot"
import { ShortcodeStore } from "../shortcodes/store"
import { assertInnerPlaybookAllowed } from "./playbook-policy"
import { getPlaybook } from "../playbooks/definitions"
import { appRoot } from "../core/app-root"
import type { ToolPermissionScope } from "../tools/permissions"
import { callBuiltinTool } from "../tools/registry"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { autonomySessionMetadata } from "../chat/internal-sessions"
import { currentUserId } from "../core/users"
const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
let scopeNumber = 0
function scope(profile: "inner_thought" | "inner_autonomy"): ToolPermissionScope {
	const sessionId = `permissions-root-${profile}-${++scopeNumber}`
	fixtureSession(chatStore(), sessionId)
	chatStore().update(sessionId, (chat) => {
		chat.metadata.meta.system =
			profile === "inner_autonomy"
				? autonomySessionMetadata("generic", currentUserId()).system
				: { kind: "inner_thought", ownerUserId: "clara" }
	})
	return { profile, sessionId, settings: { toolPermissions: defaultToolPermissions() } }
}
function exposure(permissionScope: ToolPermissionScope) {
	return createRunToolExposure({
		toolContext: {
			profile: permissionScope.profile,
			sessionId: permissionScope.sessionId,
			agentRunner: () => Promise.resolve("CONSENSUS: reject"),
		},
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
	"hides parent-only controls and inline corrections from %s workers without changing root permissions",
	async (profile) => {
		const s = scope(profile)
		const recipes = new ShortcodeStore(join(appRoot(), "data", "shortcodes"))
		const root = exposure(s)
		const rootSnapshot = loadShortcodeSnapshot(root.availableDefinitions!(), recipes, s)
		expect(rootSnapshot.recipes.map((r) => r.recipe.name)).not.toContain("bring-forward")
		expect(
			root.availableDefinitions!().some(
				(d) => d.type === "function" && d.function.name === "inner_thought_return",
			),
		).toBe(profile === "inner_thought")
		expect(
			root.availableDefinitions!().some((d) => d.type === "function" && d.function.name === "autonomy_rest"),
		).toBe(profile === "inner_autonomy")
		const id = `controls-worker-${profile}`
		fixtureSession(chatStore(), id)
		chatStore().update(id, (chat) => {
			chat.metadata.meta.system = { kind: "worker", ownerUserId: "clara", jobId: "branch", profile }
		})
		s.sessionId = id
		const tools = exposure(s)
		const snapshot = loadShortcodeSnapshot(tools.availableDefinitions!(), recipes, s)
		for (const name of ["bring-forward", "terminate-session", "rest"])
			expect(snapshot.recipes.map((r) => r.recipe.name)).not.toContain(name)
		tools.setInlineActions!(snapshot.recipes)
		expect(tools.inlineActionCorrection!("bring-forward")).toBeUndefined()
		const listed = (await tools.execute("tools_list", { group: "inner-voice" })) as string
		if (profile === "inner_thought") expect((JSON.parse(listed) as { status: string }).status).toBe("unknown_group")
		else expect(listed).toContain("inner_thought_sessions")
		for (const name of [
			"inner_thought_return",
			"inner_thought_terminate",
			"inner_thought_source",
			"autonomy_rest",
		]) {
			expect(tools.availableDefinitions!().some((d) => d.type === "function" && d.function.name === name)).toBe(
				false,
			)
			expect(listed).not.toContain(`"name":"${name}"`)
			await expect(tools.execute(name, {})).rejects.toThrow("parent private session")
			await expect(callBuiltinTool(name, {}, { profile, sessionId: id })).rejects.toThrow(
				"parent private session",
			)
		}
	},
)
it.each(["inner_thought", "inner_autonomy"] as const)(
	"hides blocked native names, schemas, discovery matches and guessed execution for %s",
	async (profile) => {
		const s = scope(profile),
			tools = exposure(s)
		const names = tools.availableDefinitions!().flatMap((d) => (d.type === "function" ? [d.function.name] : []))
		expect(names).toContain("read_file")
		expect(names).toContain("list_directory")
		expect(names).toContain("memory_create")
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
		expect(isToolAllowed(s.settings, profile, "generate_image")).toBe(profile === "inner_autonomy")
		expect(names).not.toContain("rest")
		expect(names).not.toContain("bring-forward")
		tools.setInlineActions!(snapshot.recipes)
		expect(tools.inlineActionCorrection!("speak")).toBeUndefined()
	}
})
it("honors element-specific blacklist overrides", () => {
	const s = scope("inner_autonomy")
	s.settings.toolPermissions!.profiles.inner_autonomy!.shortcodes!.video = "deny"
	const tools = exposure(s)
	const result = loadShortcodeSnapshot(
		tools.availableDefinitions!(),
		new ShortcodeStore(join(appRoot(), "data", "shortcodes")),
		s,
	)
	expect(result.recipes.map((r) => r.recipe.name)).not.toContain("video")
	expect(isToolAllowed(s.settings, s.profile, "generate_image")).toBe(true)
})
it.each(["inner_thought", "inner_autonomy"] as const)(
	"allows reviewed identity proposals in %s without granting filesystem writes, and honors an explicit blacklist",
	async (profile) => {
		const s = scope(profile)
		expect(isToolAllowed(s.settings, profile, "propose_identity_edit")).toBe(true)
		expect(isToolAllowed(s.settings, profile, "write_file")).toBe(false)
		const found = await exposure(s).execute("tools_list", { group: "identity" })
		for (const name of ["read_identity", "propose_identity_edit"]) expect(JSON.stringify(found)).toContain(name)
		s.settings.toolPermissions!.profiles[profile]!.tools.propose_identity_edit = "deny"
		const tools = exposure(s)
		const listed = JSON.parse((await tools.execute("tools_list", { group: "identity" })) as string) as {
			tools: { name: string }[]
		}
		expect(listed.tools.map((tool) => tool.name)).not.toContain("propose_identity_edit")
		await expect(tools.execute("propose_identity_edit", { key: "soul" })).rejects.toThrow("denied")
	},
)
it("allows editable media workflows while retaining capability permissions and rejecting arbitrary script playbooks", () => {
	const original = join(appRoot(), "data", "playbooks", "generate-clara-image")
	const root = mkdtempSync(join(tmpdir(), "clara-backend-"))
	directories.push(root)
	const directory = join(root, "generate-clara-image")
	cpSync(original, directory, { recursive: true })
	const backend = getPlaybook("generate-clara-image", { corePlaybookDir: root, userPlaybookDir: join(root, "user") })
	if (!backend) throw new Error("Fixture playbook not found")
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_autonomy"))).not.toThrow()
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_thought"))).toThrow("denied")
	expect(() => assertInnerPlaybookAllowed({ ...backend, id: "arbitrary" }, scope("inner_autonomy"))).toThrow(
		"Arbitrary",
	)
	appendFileSync(join(directory, "playbook.js"), "\n// changed\n")
	expect(() => assertInnerPlaybookAllowed(backend, scope("inner_autonomy"))).not.toThrow()
})

it("keeps outward phone actions out of private directed thoughts and delegated workers", () => {
	const recipes = new ShortcodeStore(join(appRoot(), "data", "shortcodes"))
	for (const profile of ["inner_thought", "inner_autonomy"] as const) {
		const s = scope(profile),
			tools = exposure(s)
		const names = loadShortcodeSnapshot(tools.availableDefinitions!(), recipes, s).recipes.map((r) => r.recipe.name)
		for (const name of ["display", "attention"]) expect(names.includes(name)).toBe(profile === "inner_autonomy")
		for (const name of ["display_set", "display_attention"])
			expect(isToolAllowed(s.settings, profile, name)).toBe(profile === "inner_autonomy")
		expect(isToolAllowed(s.settings, profile, "display_status")).toBe(true)
		const workerId = `display-worker-${profile}`
		fixtureSession(chatStore(), workerId)
		chatStore().update(workerId, (chat) => {
			chat.metadata.meta.system = { kind: "worker", ownerUserId: "clara", jobId: "branch", profile }
		})
		s.sessionId = workerId
		const worker = exposure(s)
		const workerNames = loadShortcodeSnapshot(worker.availableDefinitions!(), recipes, s).recipes.map(
			(r) => r.recipe.name,
		)
		for (const name of ["display", "attention"]) expect(workerNames).not.toContain(name)
	}
})
