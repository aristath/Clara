import { createTheme, rem } from "@mantine/core"

const monoFontFamily = "IBM Plex Mono, ui-monospace, SFMono-Regular, Consolas, monospace"

export const theme = createTheme({
	fontFamily: monoFontFamily,
	fontFamilyMonospace: monoFontFamily,
	primaryColor: "teal",
	defaultRadius: "sm",
	colors: {
		ink: [
			"#f7f4eb",
			"#ebe5d6",
			"#d7cbb2",
			"#bfae8d",
			"#a7906c",
			"#866f4d",
			"#604f37",
			"#3c3328",
			"#24211d",
			"#141413",
		],
	},
	headings: {
		fontFamily: monoFontFamily,
		fontWeight: "650",
		sizes: {
			h1: { fontSize: rem(28), lineHeight: "1.15" },
			h2: { fontSize: rem(20), lineHeight: "1.2" },
			h3: { fontSize: rem(16), lineHeight: "1.25" },
		},
	},
	components: {
		Button: {
			defaultProps: {
				size: "xs",
			},
		},
		ActionIcon: {
			defaultProps: {
				variant: "subtle",
			},
		},
		Card: {
			defaultProps: {
				radius: "sm",
				withBorder: true,
			},
		},
	},
})
