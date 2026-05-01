export type RunMode = "fast" | "balanced" | "deep"

export function normalizeRunMode(value: unknown): RunMode {
	return value === "fast" || value === "deep" ? value : "balanced"
}

export function runModeInstruction(mode: RunMode): string {
	if (mode === "fast") return "Run mode: fast. Prefer concise answers, minimal tool use, and avoid broad research unless explicitly required."
	if (mode === "deep") return "Run mode: deep. Be thorough, verify assumptions, and use tools/research when it materially improves the answer."
	return "Run mode: balanced. Use tools when helpful and keep answers proportional to the task."
}
