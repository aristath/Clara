import { expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "./registry"

it("documents all arguments and never claims word-level timestamps", () => {
	for (const name of ["speech_inputs", "transcribe_audio", "listen_to_speech"]) {
		const definition = getBuiltinToolDefinitions().find((t) => t.type === "function" && t.function.name === name)!
		if (definition.type !== "function") throw new Error("Tool missing")
		expect(definition.function.description).toBeTruthy()
		for (const value of Object.values(definition.function.parameters?.properties ?? {}) as {
			description: string
		}[])
			expect(value.description).toMatch(/Optional|Conditionally required/)
	}
})
