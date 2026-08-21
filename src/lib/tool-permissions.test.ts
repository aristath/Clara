import { describe, expect, it } from "vitest"
import { defaultToolPermissions, isToolAllowed, normalizeToolPermissions } from "@clara/shared"

describe("tool permissions", () => {
	it("allows tools by default and treats denies as explicit exceptions", () => {
		const permissions = defaultToolPermissions()

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "set_status")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "notify_user")).toBe(true)
	})

	it("preserves explicit tool overrides", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
				},
				autonomy: {
					default: "allow",
					tools: { run_shell: "deny", set_status: "deny" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "read_file")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "read_file")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "set_status")).toBe(false)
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
	})

	it("drops legacy tasks-profile entries from saved settings", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: { default: "allow", tools: {} },
				tasks: { default: "allow", tools: { run_shell: "deny" } },
			},
		})

		expect((permissions.profiles as Record<string, unknown>).tasks).toBeUndefined()
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
	})
})
