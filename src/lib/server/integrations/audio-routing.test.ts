import { expect, it, vi, beforeEach } from "vitest"
import { acquireAudioOutput } from "./audio-routing"
const run = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({
	execFile: Object.assign(() => undefined, { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}))
const outputs = [
	{ id: "jabra", label: "Jabra", available: true, isDefault: true },
	{ id: "plantronics", label: "Plantronics", available: true, isDefault: false },
]
beforeEach(() => run.mockReset().mockResolvedValue({ stdout: "42\n", stderr: "" }))
it("shares one compensated sink and releases it only after both speech and breathing finish", async () => {
	const a = await acquireAudioOutput(["jabra", "plantronics"], outputs)
	const b = await acquireAudioOutput(["plantronics", "jabra"], outputs)
	expect(a.id).toBe(b.id)
	expect(run).toHaveBeenCalledOnce()
	expect(run).toHaveBeenCalledWith(
		"pactl",
		expect.arrayContaining(["module-combine-sink", "sinks=jabra,plantronics", "latency_compensate=true"]),
		expect.anything(),
	)
	await a.release()
	expect(run).toHaveBeenCalledOnce()
	await b.release()
	expect(run).toHaveBeenLastCalledWith("pactl", ["unload-module", "42"], expect.anything())
	await b.release()
	expect(run).toHaveBeenCalledTimes(2)
})
it("uses only remaining selected speakers, with a warning, and never falls back to an unselected one", async () => {
	const selected = await acquireAudioOutput(["missing", "plantronics"], outputs)
	expect(selected.id).toBe("plantronics")
	expect(selected.warning).toContain("unavailable")
	await expect(acquireAudioOutput(["missing"], outputs)).rejects.toThrow("unavailable")
	expect((await acquireAudioOutput([], outputs)).id).toBe("jabra")
	expect(run).not.toHaveBeenCalled()
})
it("recovers after a module-load failure without leaving a leased sink", async () => {
	run.mockRejectedValueOnce(new Error("Audio unavailable"))
	await expect(acquireAudioOutput(["jabra", "plantronics"], outputs)).rejects.toThrow("Audio unavailable")
	const selected = await acquireAudioOutput(["jabra", "plantronics"], outputs)
	await selected.release()
	expect(run).toHaveBeenCalledTimes(3)
})
