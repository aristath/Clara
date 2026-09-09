import type { RunMode } from "./types.ts"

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

function estimatedBillions(model: string): number | null {
	const match = /(?:^|-)(\d+(?:\.\d+)?)b(?:-|$)/.exec(normalizeModelName(model))
	if (!match) return null
	return Number(match[1])
}

function scoreModel(model: string, mode: RunMode, needsVision: boolean): number {
	const normalized = normalizeModelName(model)
	const caps = modelCapabilitiesFor(model)
	const size = estimatedBillions(model)
	let score = 0

	if (needsVision) score += caps.multimodal ? 1000 : -1000
	if (caps.tools) score += 20
	if (caps.reasoning) score += mode === "fast" ? 0 : 40
	else if (mode === "fast") score += 50
	if (caps.contextWindow) {
		const contextUnits = caps.contextWindow / 8192
		score +=
			mode === "fast"
				? Math.min(contextUnits, 12)
				: mode === "balanced"
					? Math.min(contextUnits, 45)
					: Math.min(contextUnits, 80)
	}

	if (size !== null) {
		if (mode === "fast") score += Math.max(0, 90 - size * 2)
		else if (mode === "deep") score += Math.min(size, 80)
		else score += size >= 20 && size <= 40 ? 45 : Math.max(0, 35 - Math.abs(size - 30))
	}

	if (normalized.includes("coder")) score += mode === "deep" ? 15 : 5
	if (normalized.includes("qwen36")) score += 8
	if (normalized.includes("qwen35")) score += 5
	return score
}

export function recommendModel(models: string[] | undefined, mode: RunMode, needsVision = false): string | null {
	const candidates = (models ?? [])
		.filter(Boolean)
		.filter((model) => !needsVision || modelCapabilitiesFor(model).multimodal)
	if (candidates.length === 0) return null
	return (
		[...candidates].sort((a, b) => scoreModel(b, mode, needsVision) - scoreModel(a, mode, needsVision))[0] ?? null
	)
}

export function recommendedModels(
	models: string[] | undefined,
): Record<RunMode, { text: string | null; vision: string | null }> {
	return {
		fast: {
			text: recommendModel(models, "fast"),
			vision: recommendModel(models, "fast", true),
		},
		balanced: {
			text: recommendModel(models, "balanced"),
			vision: recommendModel(models, "balanced", true),
		},
		deep: {
			text: recommendModel(models, "deep"),
			vision: recommendModel(models, "deep", true),
		},
	}
}
