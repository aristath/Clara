export type TodoTagFlavor = "latte" | "mocha"

export interface TodoTagColors {
	container: string
	content: string
}

const TAG_TINT = 0.22
const MINIMUM_TEXT_CONTRAST = 4.5

const PALETTES = {
	latte: {
		base: "#eff1f5",
		text: "#4c4f69",
		crust: "#dce0e8",
		accents: [
			"#dc8a78",
			"#dd7878",
			"#ea76cb",
			"#8839ef",
			"#d20f39",
			"#e64553",
			"#fe640b",
			"#df8e1d",
			"#40a02b",
			"#179299",
			"#04a5e5",
			"#209fb5",
			"#1e66f5",
			"#7287fd",
		],
	},
	mocha: {
		base: "#1e1e2e",
		text: "#cdd6f4",
		crust: "#11111b",
		accents: [
			"#f5e0dc",
			"#f2cdcd",
			"#f5c2e7",
			"#cba6f7",
			"#f38ba8",
			"#eba0ac",
			"#fab387",
			"#f9e2af",
			"#a6e3a1",
			"#94e2d5",
			"#89dceb",
			"#74c7ec",
			"#89b4fa",
			"#b4befe",
		],
	},
} as const

export function todoTagColors(tag: string | undefined, flavor: TodoTagFlavor): TodoTagColors | null {
	const normalized = tag?.trim().toLowerCase()
	if (!normalized) return null
	const palette = PALETTES[flavor]
	const hash = stableTagHash(normalized)
	const accent = palette.accents[((hash % palette.accents.length) + palette.accents.length) % palette.accents.length]
	const container = mixHex(palette.base, accent, TAG_TINT)
	const candidates = [palette.text, palette.crust, palette.base, "#000000", "#ffffff"]
	const content =
		contrastRatio(palette.text, container) >= MINIMUM_TEXT_CONTRAST
			? palette.text
			: candidates.reduce((best, candidate) =>
					contrastRatio(candidate, container) > contrastRatio(best, container) ? candidate : best,
				)
	return { container, content }
}

export function contrastRatio(first: string, second: string): number {
	const lighter = Math.max(relativeLuminance(first), relativeLuminance(second))
	const darker = Math.min(relativeLuminance(first), relativeLuminance(second))
	return (lighter + 0.05) / (darker + 0.05)
}

function stableTagHash(tag: string): number {
	let hash = 0
	for (let index = 0; index < tag.length; index += 1) hash = (Math.imul(hash, 31) + tag.charCodeAt(index)) | 0
	return hash
}

function mixHex(start: string, end: string, amount: number): string {
	const first = rgb(start)
	const second = rgb(end)
	return `#${[0, 1, 2]
		.map((index) =>
			Math.round(first[index] + (second[index] - first[index]) * amount)
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`
}

function relativeLuminance(color: string): number {
	const channels = rgb(color).map((value) => {
		const normalized = value / 255
		return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
	})
	return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

function rgb(color: string): [number, number, number] {
	return [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16)) as [number, number, number]
}
