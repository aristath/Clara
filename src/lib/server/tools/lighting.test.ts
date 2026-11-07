import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { LightingEngine, lightingController } from "../lighting/engine"
import { sdkServer } from "../lighting/test-sdk"
import { getBuiltinToolDefinitions } from "./registry"
import { callTestTool, testTool } from "./native-tool-test-support"
import { lightingEffect } from "../../../server/lighting-effect.ts"
import { normalizeToolArguments } from "./argument-normalization"
let engine: LightingEngine, sdk: Awaited<ReturnType<typeof sdkServer>>, directory: string
beforeEach(async () => {
	sdk = await sdkServer()
	directory = mkdtempSync(join(tmpdir(), "clara-lighting-tools-"))
	engine = new LightingEngine({ directory, address: sdk.address })
	vi.spyOn(lightingController, "control").mockImplementation((...args) => engine.control(...args))
	vi.spyOn(lightingController, "set").mockImplementation((...args) => engine.set(...args))
	vi.spyOn(lightingController, "status").mockImplementation((...args) => engine.status(...args))
	vi.spyOn(lightingController, "stop").mockImplementation((...args) => engine.stop(...args))
	vi.spyOn(lightingController, "list").mockImplementation((...args) => engine.list(...args))
	vi.spyOn(lightingController, "get").mockImplementation((...args) => engine.get(...args))
	vi.spyOn(lightingController, "save").mockImplementation((...args) => engine.save(...args))
	vi.spyOn(lightingController, "playNamed").mockImplementation((...args) => engine.playNamed(...args))
})
afterEach(async () => {
	await engine.shutdown()
	await sdk.close()
	rmSync(directory, { recursive: true, force: true })
	vi.restoreAllMocks()
})
async function call(name: string, args: Record<string, unknown> = {}) {
	const result = await callTestTool(name, args)
	if (!result || typeof result === "string") throw new Error("Expected structured receipt")
	return result
}
function lightingTools() {
	return getBuiltinToolDefinitions().flatMap((tool) =>
		tool.type === "function" && (tool.function.name === "control_lighting" || tool.function.name.startsWith("led_"))
			? [testTool(tool.function.name)]
			: [],
	)
}
it("preserves the complete tool surface and one-call heartbeat receipts", async () => {
	expect(lightingTools().map((t) => t.name)).toEqual([
		"control_lighting",
		"led_status",
		"led_set",
		"led_animations",
		"led_animation_save",
		"led_animation_play",
		"led_stop",
	])
	const result = await call("control_lighting", {
		animation: { type: "heartbeat", colors: ["#000000", "#aaaaaa"], rate: 90 },
	})
	expect(result.text).toBe("heartbeat started at 90 heartbeats per minute.")
	expect(result.data).toMatchObject({
		playing: true,
		animation: { name: "heartbeat", rate: 90, colors: ["000000", "aaaaaa"], repeat: 0 },
	})
})
it("normalizes nested numeric representations through the existing schema", async () => {
	const definition = lightingTools()[0].definition
	if (definition.type !== "function") throw new Error("Missing schema")
	const args = normalizeToolArguments(
		{ animation: { type: "heartbeat", colors: ["000000", "aaaaaa"], rate: "90" } },
		definition.function.parameters,
	)
	expect((await call("control_lighting", args)).text).toBe("heartbeat started at 90 heartbeats per minute.")
})
it("supports direct colors, read-only status, stop and off through the same interface", async () => {
	expect((await call("control_lighting", { color: "#aaaaaa", target: "top" })).text).toBe("Lighting colors accepted.")
	expect(sdk.colors().slice(12)).toEqual(Array<string>(12).fill("000080"))
	const count = sdk.writes.length
	expect((await call("control_lighting")).ok).toBe(true)
	expect(sdk.writes).toHaveLength(count)
	expect((await call("control_lighting", { action: "stop" })).text).toContain("holding the last frame")
	expect((await call("control_lighting", { action: "off" })).text).toBe("Case lighting is off.")
	expect(sdk.colors()).toEqual(Array<string>(24).fill("000000"))
})
it("rejects ambiguous calls before accessing hardware", async () => {
	for (const args of [
		{ animation: { type: "heartbeat" }, color: "ffffff" },
		{ animation: { type: "heartbeat" }, action: "stop" },
		{ animation: { type: "heartbeat" }, transition_ms: 100 },
		{ animation: { type: "heartbeat", rate: -1 } },
		{ action: "invalid" },
	])
		await expect(call("control_lighting", args)).rejects.toThrow()
	expect(sdk.packets).toHaveLength(0)
})
it("preserves legacy saved-program, listing, direct-set and stop receipts", async () => {
	const before = await call("led_animations")
	expect(before.data?.animations as unknown[]).toHaveLength(5)
	const value = {
		name: "authored",
		description: "Two colors",
		repeat: 0,
		steps: [{ colors: ["123456", "abcdef"], hold_ms: 100 }],
	}
	expect((await call("led_animation_save", value)).text).toBe(
		"Saved LED animation authored; playback has not changed.",
	)
	expect(sdk.writes).toHaveLength(0)
	expect(JSON.parse(readFileSync(join(directory, "authored.json"), "utf8"))).toMatchObject({
		name: "authored",
		repeat: 0,
	})
	expect((await call("led_animations", { name: "authored" })).data).toMatchObject({
		animations: [{ name: "authored", source: "saved" }],
	})
	expect((await call("led_animation_play", { name: "authored" })).data).toMatchObject({ playing: true })
	expect((await call("led_status")).ok).toBe(true)
	expect((await call("led_stop")).text).toBe("LED playback stopped; the last colors remain displayed.")
	await call("led_set", { colors: ["112233", "445566"] })
	expect(sdk.colors()).toEqual([...Array<string>(12).fill("112233"), ...Array<string>(12).fill("445566")])
	await call("led_stop", { off: true })
	expect(sdk.colors()).toEqual(Array<string>(24).fill("000000"))
})

it("uses the existing lighting owner for finite native effect requests", async () => {
	const value = {
		name: "native-authored",
		description: "Native effect",
		repeat: 1,
		steps: [{ colors: ["112233"], hold_ms: 1 }],
	}
	expect(await lightingEffect({ method: "save", args: [value] })).toMatchObject({ name: value.name })
	expect(await lightingEffect({ method: "get", args: [value.name] })).toMatchObject({
		name: value.name,
		source: "saved",
	})
	const listing = (await lightingEffect({ method: "list" })) as { animations: { name: string }[] }
	expect(listing.animations.some((animation) => animation.name === value.name)).toBe(true)
	expect(await lightingEffect({ method: "playNamed", args: [{ name: value.name }] })).toMatchObject({ playing: true })
	await lightingEffect({ method: "stop" })
	await lightingEffect({ method: "set", args: [{ color: "112233" }] })
	expect(await lightingEffect({ method: "status" })).toMatchObject({ connected: true })
	expect(await lightingEffect({ method: "control", args: [{ action: "off" }] })).toMatchObject({ kind: "off" })
	expect(sdk.colors()).toEqual(Array<string>(24).fill("000000"))
	const writes = sdk.writes.length
	await expect(lightingEffect({ method: "not-a-controller-method" })).rejects.toThrow("Unknown lighting effect")
	expect(sdk.writes).toHaveLength(writes)
})
