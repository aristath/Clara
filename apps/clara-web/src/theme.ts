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
	// Floor every text size at 0.875rem (14px) — nothing below is legible on a phone, and
	// the "xs" default (0.75rem) is banned. Main text is 1rem. Sizes are rem, never px.
	fontSizes: {
		xs: rem(14),
		sm: rem(14),
		md: rem(16),
		lg: rem(18),
		xl: rem(20),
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
		// Inputs at 1rem (16px): under 16px iOS Safari auto-zooms on focus, which makes the
		// page pan horizontally the moment the composer is tapped.
		Input: { defaultProps: { size: "md" } },
		InputBase: { defaultProps: { size: "md" } },
		TextInput: { defaultProps: { size: "md" } },
		Textarea: { defaultProps: { size: "md" } },
		Select: { defaultProps: { size: "md" } },
		PasswordInput: { defaultProps: { size: "md" } },
		NumberInput: { defaultProps: { size: "md" } },
	},
})
