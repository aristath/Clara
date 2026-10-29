import { createConnection } from "node:net"
import type { SystemGpuPower } from "@clara/shared"

const socketPaths = ["/run/host/run/clara-gpu-power/control.sock", "/run/clara-gpu-power/control.sock"]

function validate(value: unknown): SystemGpuPower {
	const power = value as Partial<SystemGpuPower> | null
	if (
		!power ||
		typeof power.gpuId !== "string" ||
		!/^0000:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(power.gpuId) ||
		typeof power.powerLimitWatts !== "number" ||
		!Number.isFinite(power.powerLimitWatts) ||
		power.powerLimitWatts <= 0 ||
		power.normalPowerLimitWatts !== 275 ||
		power.turboPowerLimitWatts !== 350
	)
		throw new Error("Invalid GPU power status")
	return power as SystemGpuPower
}

function request(socketPath: string, action: "status" | "normal" | "turbo"): Promise<SystemGpuPower> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath)
		let response = ""
		const fail = (error: Error) => {
			socket.destroy()
			reject(error)
		}
		socket.setTimeout(4000, () => fail(new Error("GPU power control timed out")))
		socket.on("error", fail)
		socket.on("connect", () => socket.write(`${JSON.stringify({ action })}\n`))
		socket.on("data", (data: Buffer) => {
			response += data.toString("utf8")
			if (response.length > 4096) return fail(new Error("Invalid GPU power response"))
			if (!response.includes("\n")) return
			socket.destroy()
			try {
				const value = JSON.parse(response.split("\n")[0]) as unknown
				if (value && typeof value === "object" && "error" in value) throw new Error("GPU power control failed")
				resolve(validate(value))
			} catch (error) {
				reject(error instanceof Error ? error : new Error("Invalid GPU power response"))
			}
		})
		socket.on("end", () => {
			if (!response.includes("\n")) fail(new Error("Incomplete GPU power response"))
		})
	})
}

async function control(action: "status" | "normal" | "turbo"): Promise<SystemGpuPower> {
	for (const path of socketPaths) {
		try {
			return await request(path, action)
		} catch (error) {
			if (!["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
		}
	}
	throw new Error("GPU power control is unavailable")
}

export async function readGpuPower(): Promise<SystemGpuPower | null> {
	try {
		return await control("status")
	} catch {
		return null
	}
}

export async function setGpuTurbo(turbo: boolean): Promise<SystemGpuPower> {
	const result = await control(turbo ? "turbo" : "normal")
	if (result.powerLimitWatts !== (turbo ? result.turboPowerLimitWatts : result.normalPowerLimitWatts))
		throw new Error("GPU power limit was not applied")
	return result
}
