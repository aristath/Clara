import { afterEach, expect, it } from "vitest"
import { cpSync, mkdtempSync, rmSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import defaults from "../../../../packages/settings/defaults.json" with { type: "json" }
import { createRunToolExposure } from "../chat/tool-exposure"
import { toolPolicy } from "../chat/tool-policy"
import { getPlaybook } from "../playbooks/definitions"
import { appRoot } from "../core/app-root"
import { permittedTools, type ToolPermissionScope } from "../tools/permissions"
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
	return {
		profile,
		sessionId,
		settings: {
			toolPermissions: structuredClone(
				defaults.toolPermissions,
			) as import("../../../../apps/clara-ui/src/browser/index.js").ToolPermissionsSettings,
		},
	}
}
function exposure(permissionScope: ToolPermissionScope) {
	return createRunToolExposure({
		toolContext: {
			profile: permissionScope.profile,
			sessionId: permissionScope.sessionId,
			agentAvailable: true,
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
	"exposes direct controls only in their permitted %s root sessions",
	async (profile) => {
		const s = scope(profile)
		const root = exposure(s)
		const visible = root.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
		expect(visible).toContain("presence_write")
		expect(visible).toContain("display_status")
		expect(visible.includes("inner_thought_terminate")).toBe(profile === "inner_thought")
		for (const name of ["display_set", "display_attention"])
			expect(visible.includes(name)).toBe(profile === "inner_autonomy")
		const workerId = `native-controls-worker-${profile}`
		fixtureSession(chatStore(), workerId)
		chatStore().update(workerId, (chat) => {
			chat.metadata.meta.system = { kind: "worker", ownerUserId: "clara", jobId: "branch", profile }
		})
		s.sessionId = workerId
		const worker = exposure(s)
		for (const name of [
			"inner_thought_return",
			"inner_thought_terminate",
			"inner_thought_source",
			"display_set",
			"display_attention",
			"autonomy_rest",
		]) {
			expect(
				worker.availableDefinitions!().some((tool) => tool.type === "function" && tool.function.name === name),
			).toBe(false)
			await expect(worker.execute(name, {})).rejects.toThrow()
		}
	},
)

it("honors explicit native presence and display permission overrides", async () => {
	const s = scope("inner_autonomy")
	for (const name of ["presence_write", "display_set", "display_attention"])
		s.settings.toolPermissions!.profiles.inner_autonomy!.tools[name] = "deny"
	const tools = exposure(s)
	for (const name of ["presence_write", "display_set", "display_attention"]) {
		expect(tools.visibleTools().some((tool) => tool.type === "function" && tool.function.name === name)).toBe(false)
		await expect(tools.execute(name, {})).rejects.toThrow("denied")
	}
})
it.each(["inner_thought", "inner_autonomy"] as const)(
	"hides blocked native names, schemas, discovery matches and guessed execution for %s",
	async (profile) => {
		const s = scope(profile),
			tools = exposure(s)
		const names = tools.availableDefinitions!().flatMap((d) => (d.type === "function" ? [d.function.name] : []))
		expect(names).toContain("read_file")
		expect(names).toContain("list_directory")
		expect(names).not.toContain("memory_create")
		for (const name of ["run_shell", "write_file", "generate_speech"]) {
			expect(names).not.toContain(name)
			const search = await tools.execute("tools_list", {
				group: (
					{
						run_shell: "shell",
						write_file: "files",
						generate_speech: "voice",
					} as Record<string, string>
				)[name],
			})
			expect(JSON.stringify(search)).not.toContain(`"name":"${name}"`)
			await expect(tools.execute(name, {})).rejects.toThrow()
			await expect(callBuiltinTool(name, {}, { profile })).rejects.toThrow("denied")
		}
	},
)
it.each(["inner_thought", "inner_autonomy"] as const)(
	"allows reviewed identity proposals in %s without granting filesystem writes, and honors an explicit blacklist",
	async (profile) => {
		const s = scope(profile)
		const permitted = permittedTools(s, ["propose_identity_edit", "write_file"])
		expect(permitted).toContain("propose_identity_edit")
		expect(permitted).not.toContain("write_file")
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
	expect(() => toolPolicy("authorize-playbook", scope("inner_autonomy"), { playbook: backend })).not.toThrow()
	expect(() => toolPolicy("authorize-playbook", scope("inner_thought"), { playbook: backend })).toThrow("denied")
	expect(() =>
		toolPolicy("authorize-playbook", scope("inner_autonomy"), { playbook: { ...backend, id: "arbitrary" } }),
	).toThrow("Arbitrary")
	appendFileSync(join(directory, "playbook.js"), "\n// changed\n")
	expect(() => toolPolicy("authorize-playbook", scope("inner_autonomy"), { playbook: backend })).not.toThrow()
})
