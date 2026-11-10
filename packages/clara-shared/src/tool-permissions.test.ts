import { describe, expect, it } from "vitest"
import { normalizeToolPermissions, toolExposureFor, toolPermissionFor } from "./tool-permissions"

describe("tool exposure", () => {
	it("preserves existing defaults and keeps profiles independent", () => {
		expect(toolExposureFor({}, "chat", "generate_image")).toBe("exposed")
		expect(toolExposureFor({}, "playbooks", "generate_image")).toBe("discoverable")
		expect(toolExposureFor({}, "chat", "mcp__example__lookup")).toBe("discoverable")
		const settings = {
			toolPermissions: normalizeToolPermissions({
				profiles: {
					chat: {
						default: "deny",
						exposure: { mcp__example__lookup: "exposed", generate_image: "discoverable" },
					},
				},
			}),
		}
		expect(toolExposureFor(settings, "chat", "mcp__example__lookup")).toBe("exposed")
		expect(toolPermissionFor(settings, "chat", "mcp__example__lookup")).toBe("deny")
		expect(toolExposureFor(settings, "inner_thought", "mcp__example__lookup")).toBe("discoverable")
		expect(toolExposureFor(settings, "chat", "generate_image")).toBe("discoverable")
	})
	it("normalizes exposure without discarding access settings", () => {
		const value = normalizeToolPermissions({
			profiles: {
				chat: { tools: { read_file: "deny" }, exposure: { " read_file ": "exposed", write_file: "allow" } },
			},
		})
		expect(value.profiles.chat?.exposure).toEqual({ read_file: "exposed" })
		expect(value.profiles.chat?.tools.read_file).toBe("deny")
		expect(normalizeToolPermissions(value)).toEqual(value)
	})
})
