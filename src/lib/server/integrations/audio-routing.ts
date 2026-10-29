import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"
const combined = new Map<string, { module: string; refs: number }>()
let changes = Promise.resolve()
export const combinedOutputPrefix = "clara_outputs_"
export interface OutputDevice {
	id: string
	label: string
	available: boolean
	isDefault: boolean
}
/** A lease keeps a shared, latency-compensated output alive through speech and breathing. */
export async function acquireAudioOutput(devices: readonly string[], outputs: OutputDevice[]) {
	const requested = devices.length
		? [...new Set(devices)]
		: outputs.filter((output) => output.isDefault).map((output) => output.id)
	const available = requested.filter((id) => outputs.some((output) => output.id === id && output.available))
	const missing = requested.filter((id) => !available.includes(id))
	if (!available.length)
		throw new Error(
			"The selected audio outputs are disconnected or unavailable. Choose another output in Settings.",
		)
	const warning = missing.length
		? "Some selected speakers are unavailable; playback uses the remaining selected speakers."
		: ""
	if (available.length === 1) return { id: available[0], warning, release: () => Promise.resolve() }
	const exec = promisify(execFile)
	const id =
		combinedOutputPrefix +
		createHash("sha256")
			.update([...available].sort().join("\n"))
			.digest("hex")
			.slice(0, 16)
	const acquire = changes.then(async () => {
		let record = combined.get(id)
		if (!record) {
			const { stdout } = await exec(
				"pactl",
				[
					"load-module",
					"module-combine-sink",
					`sink_name=${id}`,
					`sinks=${available.join(",")}`,
					"latency_compensate=true",
					"sink_properties=device.description=Clara_selected_speakers",
				],
				{ timeout: 5000 },
			)
			record = { module: stdout.trim(), refs: 0 }
			combined.set(id, record)
		}
		record.refs++
	})
	changes = acquire.catch(() => undefined)
	await acquire
	let released = false
	return {
		id,
		warning,
		release: async () => {
			if (released) return
			released = true
			const release = changes.then(async () => {
				const record = combined.get(id)
				if (!record || --record.refs > 0) return
				try {
					await exec("pactl", ["unload-module", record.module], { timeout: 5000 })
				} finally {
					combined.delete(id)
				}
			})
			changes = release.catch(() => undefined)
			await release
		},
	}
}
