import { builtinToolDefinition } from "../tools/native-registry.ts"

export function imageToolDefinition(name: "generate_image" | "edit_image") {
	return builtinToolDefinition(name)
}
