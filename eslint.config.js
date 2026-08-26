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
			// Convention: a leading underscore marks an intentionally-unused binding.
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
			],
			// Standard React config: async handlers on JSX event props are fine.
			"@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
		},
	},

	// React hooks correctness (rules-of-hooks, exhaustive-deps) for the web app.
	{
		files: ["apps/clara-web/**/*.{ts,tsx}"],
		extends: [reactHooks.configs.flat["recommended-latest"]],
	},

	// Browser JS — the kiosk page renderer runs in Firefox.
	{
		files: ["apps/avatar-kiosk/renderer.js"],
		languageOptions: { sourceType: "module", globals: { ...globals.browser } },
	},

	// Node JS — the kiosk server, build scripts, root config files, and task step
	// scripts. Task step files (.mjs) run as real Node subprocesses via the runner;
	// only the orchestrator `task.js` runs in the VM sandbox (it declares its
	// injected globals inline instead).
	{
		files: [
			"apps/avatar-kiosk/server.mjs",
			"apps/*/scripts/**/*.{js,mjs}",
			"scripts/**/*.{js,mjs}",
			"packages/**/*.{js,mjs,cjs}",
			"data/tasks/**/*.mjs",
			"*.{js,mjs,cjs}",
		],
		languageOptions: { globals: { ...globals.node } },
	},

	// Tests / e2e run under Node (vitest).
	{
		files: ["**/*.{test,spec}.{ts,tsx}", "**/*.e2e.ts", "vitest.setup.ts"],
		languageOptions: { globals: { ...globals.node } },
	},

	// Plain JS never gets the type-aware rule set. Apply the same unused-vars
	// convention as TypeScript so a leading underscore marks an intentionally-unused
	// binding everywhere (the type-aware block sets this for .ts via the TS rule).
	{
		files: ["**/*.{js,mjs,cjs}"],
		extends: [tseslint.configs.disableTypeChecked],
		rules: {
			"no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
			],
		},
	},

	// Turn off rules that conflict with Prettier — must be last.
	prettier,
)
