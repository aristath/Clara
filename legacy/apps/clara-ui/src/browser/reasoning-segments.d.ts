export interface ReasoningSegment {
	type: "MESSAGE" | "REASONING"
	body: string
	unclosed?: boolean
}
/** Legacy provider tags delimit reasoning; Markdown code examples remain literal text. */
export declare function reasoningSegments(text: string, caseInsensitive?: boolean): ReasoningSegment[]
