import { lightingController } from "../lib/server/lighting/engine.ts"

/** Temporary M5.6 bridge to the existing hardware and saved-program owner. */
export async function lightingEffect(
	effect: { method: unknown; args?: unknown[] },
	signal?: AbortSignal,
): Promise<unknown> {
	const [value] = effect.args ?? []
	switch (effect.method) {
		case "control":
			return lightingController.control(value, signal)
		case "set":
			return lightingController.set(value, signal)
		case "status":
			return lightingController.status()
		case "stop":
			return lightingController.stop()
		case "list":
			return lightingController.list()
		case "get":
			return lightingController.get(value as string)
		case "save":
			return lightingController.save(value, signal)
		case "playNamed":
			return lightingController.playNamed(value, signal)
		default:
			throw new Error("Unknown lighting effect")
	}
}
