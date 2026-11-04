import capabilityData from "../../llm-response/model-capabilities.json" with { type: "json" }
export interface ModelCapabilities {
	multimodal: boolean
	tools: boolean
	reasoning: boolean
	contextWindow: number | null
	defaultTemperature: number | null
	notes?: string
}

const DEFAULT_CAPABILITIES: ModelCapabilities = capabilityData.defaults
const RULES = capabilityData.rules.map((rule) => ({
	pattern: new RegExp(rule.pattern),
	capabilities: rule.capabilities,
}))

export function normalizeModelName(model?: string | null): string {
	return (model ?? "").trim().toLowerCase().replace(/\./g, "")
}

export function modelCapabilitiesFor(model?: string | null): ModelCapabilities {
	const normalized = normalizeModelName(model)
	return RULES.reduce<ModelCapabilities>(
		(caps, rule) => (rule.pattern.test(normalized) ? { ...caps, ...rule.capabilities } : caps),
		{ ...DEFAULT_CAPABILITIES },
	)
}

export function modelSupportsMultimodalInput(model?: string | null): boolean {
	return modelCapabilitiesFor(model).multimodal
}
