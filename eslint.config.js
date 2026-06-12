import js from "@eslint/js"
import tseslint from "typescript-eslint"
import reactHooks from "eslint-plugin-react-hooks"
import prettier from "eslint-config-prettier"
import globals from "globals"

export default tseslint.config(
	{
		ignores: [
			"**/node_modules/**",
			"**/dist/**",
			"**/build/**",
			".svelte-kit/**",
			"**/coverage/**",
			"apps/avatar-kiosk/vendor/**",
			"apps/*/target/**",
			"**/*.min.js",
		],
	},

	js.configs.recommended,

	// Type-aware linting for all first-party TypeScript.
	{
		files: ["**/*.{ts,tsx,mts,cts}"],
		extends: [...tseslint.configs.recommendedTypeChecked, ...tseslint.configs.stylisticTypeChecked],
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
			],
			// Allow void-returning handlers on JSX event props.
			"@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
			// Visible but non-blocking: these fire at untyped (any) boundaries we adopt gradually.
			"@typescript-eslint/no-explicit-any": "warn",
			"@typescript-eslint/no-unsafe-assignment": "warn",
			"@typescript-eslint/no-unsafe-member-access": "warn",
			"@typescript-eslint/no-unsafe-call": "warn",
			"@typescript-eslint/no-unsafe-return": "warn",
			"@typescript-eslint/no-unsafe-argument": "warn",
		},
	},

	// React hooks correctness (rules-of-hooks, exhaustive-deps) for the web app.
	{
		files: ["apps/clara-web/**/*.{ts,tsx}"],
		extends: [reactHooks.configs.flat["recommended-latest"]],
	},

	// Browser JS — the kiosk page + avatar renderer.
	{
		files: ["apps/avatar-kiosk/**/*.{js,mjs}"],
		languageOptions: { sourceType: "module", globals: { ...globals.browser } },
	},

	// Node JS — build scripts and root config files.
	{
		files: ["scripts/**/*.{js,mjs}", "*.{js,mjs,cjs}"],
		languageOptions: { globals: { ...globals.node } },
	},

	// Tests / e2e run under Node (vitest).
	{
		files: ["**/*.{test,spec}.{ts,tsx}", "**/*.e2e.ts", "vitest.setup.ts"],
		languageOptions: { globals: { ...globals.node } },
	},

	// Plain JS never gets the type-aware rule set.
	{
		files: ["**/*.{js,mjs,cjs}"],
		extends: [tseslint.configs.disableTypeChecked],
	},

	// Turn off rules that conflict with Prettier — must be last.
	prettier,
)
