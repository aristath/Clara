import { beforeEach, expect, it, vi } from "vitest"
const controller = vi.hoisted(() => ({ play: vi.fn(), set: vi.fn(), status: vi.fn(), stop: vi.fn() }))
vi.mock("../lighting/controller", () => ({ lightingController: controller }))
import { lightingTools } from "./lighting"
import { normalizeToolArguments } from "./argument-normalization"
const control = lightingTools.find((tool) => tool.name === "control_lighting")!
beforeEach(() => {
	vi.resetAllMocks()
	controller.status.mockResolvedValue({ connected: true, playing: false })
})

it("executes the one-call interface with BPM and palette metadata for status", async () => {
	await control.execute({ animation: { type: "heartbeat", colors: ["#000000", "#aaaaaa"], rate: 90 } })
	expect(controller.play).toHaveBeenCalledWith(expect.objectContaining({ name: "heartbeat", repeat: 0 }), undefined, {
		target: undefined,
		controls: { type: "heartbeat", colors: ["000000", "aaaaaa"], rate: 90 },
	})
	expect(controller.set).not.toHaveBeenCalled()
})

it("exposes and normalizes nested animation controls, including numeric representations", async () => {
	if (control.definition.type !== "function") throw new Error("Missing function")
	const args = normalizeToolArguments(
		{ animation: { type: "heartbeat", colors: ["#000000", "#aaaaaa"], rate: "90" } },
		control.definition.function.parameters,
	)
	await control.execute(args)
	expect(controller.play).toHaveBeenCalled()
})

it("supports direct colors, status, stop, and off through the same tool", async () => {
	await control.execute({ color: "#aaaaaa", target: "top", transition_ms: 500 })
	expect(controller.set).toHaveBeenCalledWith({ color: "#aaaaaa", target: "top", transition_ms: 500 }, undefined)
	await control.execute({})
	expect(controller.status).toHaveBeenCalledOnce()
	await control.execute({ action: "stop" })
	expect(controller.stop).toHaveBeenCalledOnce()
	await control.execute({ action: "off" })
	expect(controller.set).toHaveBeenLastCalledWith({ color: "000000" }, undefined)
})

it("rejects ambiguous calls before invoking hardware", async () => {
	for (const args of [
		{ animation: { type: "heartbeat" }, color: "ffffff" },
		{ animation: { type: "heartbeat" }, action: "stop" },
		{ animation: { type: "heartbeat" }, transition_ms: 100 },
		{ animation: { type: "heartbeat", rate: -1 } },
		{ action: "invalid" },
	])
		await expect(control.execute(args)).rejects.toThrow()
	expect(controller.play).not.toHaveBeenCalled()
	expect(controller.set).not.toHaveBeenCalled()
	expect(controller.stop).not.toHaveBeenCalled()
})
