export interface Segment {
	type: "text" | "think"
	text: string
}
/** Reasoning segmentation only; historical tool text is normalized at the display boundary. */
export declare function parseSegments(raw: string): Segment[]
