import { describe, expect, it } from "vitest"
import { defaultToolPermissions, isToolAllowed, normalizeToolPermissions } from "@clara/shared"

describe("tool permissions", () => {
	it("normalizes common tools without changing their permission", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
					common: ["event_query", " event_query ", "run_shell", null, ""],
				},
			},
		})
		expect(permissions.profiles.chat?.common).toEqual(["event_query", "run_shell"])
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(false)
		expect(defaultToolPermissions().profiles.chat?.common).toEqual([])
	})
	it("allows tools by default and treats denies as explicit exceptions", () => {
		const permissions = defaultToolPermissions()

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
	})

	it("preserves explicit tool overrides", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "read_file")).toBe(true)
	})

	it("ignores malformed tool overrides instead of disabling tools", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "nope" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "playbooks", "run_shell")).toBe(true)
	})

	it("drops the obsolete autonomy profile because scheduled turns use chat permissions", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: { default: "allow", tools: {} },
				autonomy: { default: "deny", tools: { run_shell: "deny" } },
			},
		})

		expect((permissions.profiles as Record<string, unknown>).autonomy).toBeUndefined()
	})
})

it("retains the former tasks profile and renames its tool overrides", () => {
	const permissions = normalizeToolPermissions({
		profiles: {
			tasks: { default: "deny", tools: { run_task: "allow", read_task_run: "deny" }, common: ["run_task"] },
		},
	})
	expect(permissions.profiles.playbooks).toMatchObject({
		default: "deny",
		tools: { run_playbook: "allow", read_playbook_run: "deny" },
		common: ["run_playbook"],
	})
	expect(permissions.profiles).not.toHaveProperty("tasks")
})
