import { describe, expect, it } from "vitest"
import { defaultToolPermissions, isToolAllowed, normalizeToolPermissions } from "./tool-permissions"

describe("tool permissions", () => {
	it("keeps chat permissive by default and autonomy profiles restrictive by default", () => {
		const permissions = defaultToolPermissions()

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "avatar_set_expression")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "display_surface")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "remember_memory")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "user_autonomy", "notify_user")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "user_autonomy", "display_surface")).toBe(false)
	})

	it("preserves explicit tool overrides", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
				},
				generic_autonomy: {
					default: "deny",
					tools: { run_task: "allow", avatar_set_expression: "deny" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "read_file")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "run_task")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "generic_autonomy", "avatar_set_expression")).toBe(false)
	})

})
