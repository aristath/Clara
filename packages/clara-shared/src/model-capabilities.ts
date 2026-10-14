export interface ModelCapabilities {
	multimodal: boolean
	tools: boolean
	reasoning: boolean
	contextWindow: number | null
	defaultTemperature: number | null
	notes?: string
}

const DEFAULT_CAPABILITIES: ModelCapabilities = {
	multimodal: false,
	tools: true,
	reasoning: true,
	contextWindow: null,
	defaultTemperature: null,
}

const RULES: { pattern: RegExp; capabilities: Partial<ModelCapabilities> }[] = [
	{
		pattern: /^qwen38-27b(?:-|$)/,
		capabilities: {
			multimodal: true,
			contextWindow: 262144,
			notes: "Qwen 3.8 27B vision and video projector configured locally.",
		},
	},
	{
		pattern: /^qwen35-35b-a3b(?:-|$)/,
		capabilities: {
			multimodal: true,
			contextWindow: 131072,
			notes: "Qwen 3.5 A3B vision projector configured locally.",
		},
	},
	{
		pattern: /^qwen36-35b-a3b(?:-|$)/,
		capabilities: {
			multimodal: true,
			contextWindow: 131072,
			notes: "Qwen 3.6 A3B vision projector configured locally.",
		},
	},
	{
		pattern: /^qwen36-27b(?:-|$)/,
		capabilities: {
			multimodal: true,
			contextWindow: 131072,
			notes: "Qwen 3.6 27B vision projector configured locally.",
		},
	},
	{
		pattern: /(?:-|^)nonthink(?:-|$)/,
		capabilities: { reasoning: false },
	},
	{
		pattern: /^gpt-oss-/,
		capabilities: { contextWindow: 131072 },
	},
	{
		pattern: /^qwen3-coder-.*1m/,
		capabilities: { contextWindow: 1000000 },
	},
]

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
