import type { Settings, ToolPermissionProfileId } from "../../../../apps/clara-ui/src/browser/index.js"
import type { ModelClient } from "./native-request"
import { responseCall } from "./response-engine"
import { subconciousConnection } from "../integrations/subconcious"

interface ModelRoute {
	overrides: Partial<Settings>
	client: ModelClient
	model: string
	subconsciousModel: boolean
	reasoningLevels: string[]
	effectiveReasoningEffort?: string | null
	effectiveTemperature?: number
}

/** Settings reads stay with their owner; native policy selects the connection. */
export async function routeModel(
	settings: Settings,
	input: {
		kind: "chat" | "playbook" | "isolated"
		profile?: ToolPermissionProfileId
		brain?: unknown
		background?: boolean
		worker?: boolean
		newThought?: boolean
		selectedEffort?: unknown
		temperature?: number
		agentTemperature?: number
	},
): Promise<ModelRoute> {
	const query = { settings, ...input }
	const route = responseCall<ModelRoute>("model-route", [query])
	return route.subconsciousModel
		? responseCall("model-route", [{ ...query, connection: await subconciousConnection() }])
		: route
}

type ReasoningSettings = Pick<Settings, "reasoningLevels" | "defaultReasoningEffort">
interface ModelReasoning {
	levels: string[]
	defaultEffort?: string
	effort?: string
}
export function reasoningOptions(settings: ReasoningSettings = {}): ModelReasoning {
	return responseCall("model-reasoning", [{ settings }])
}
export function resolveReasoningEffort(settings: ReasoningSettings, selectedEffort: unknown): string | undefined {
	return responseCall<ModelReasoning>("model-reasoning", [{ settings, selectedEffort }]).effort
}
