/**
 * Splits a streamed chat delta into its content and reasoning text. Local
 * backends surface reasoning under different keys (`reasoning_content` for
 * llama.cpp's deepseek reasoning-format, `thinking` for others); we take the
 * first present rather than concatenating, so a backend that mirrors a field
 * cannot duplicate the reasoning stream.
 */
export interface DeltaParts {
	content: string
	reasoning: string
}

interface StreamDelta {
	content?: string | null
	reasoning_content?: string | null
	thinking?: string | null
	reasoning?: string | null
}

export function extractDelta(delta: StreamDelta | undefined | null): DeltaParts {
	return {
		content: str(delta?.content),
		reasoning: str(delta?.reasoning_content) || str(delta?.thinking) || str(delta?.reasoning),
	}
}

function str(value: string | null | undefined): string {
	return typeof value === "string" ? value : ""
}
