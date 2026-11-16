import { ESLint } from "eslint"
import globals from "globals"
import { readFile, readdir } from "node:fs/promises"
import { resolve, join } from "node:path"
const root = resolve(import.meta.dirname, "../../..")
const lint = new ESLint({
	overrideConfigFile: true,
	overrideConfig: [
		{
			files: ["**/*.mjs"],
			languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.browser },
			rules: { "no-undef": "error" },
		},
	],
})
const files = process.argv.slice(2)
if (!files.length) {
	files.push(join(root, "apps/clara-ui/templates/layout.html"))
	for (const folder of ["components", "pages"])
		for (const name of await readdir(join(root, "apps/clara-ui/templates", folder)))
			if (name.endsWith(".html")) files.push(join(root, "apps/clara-ui/templates", folder, name))
}
let errors = 0,
	modules = 0
for (const file of files) {
	const html = await readFile(file, "utf8")
	for (const block of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
		modules++
		const results = await lint.lintText(block[1], { filePath: "native-template.mjs" })
		for (const result of results)
			for (const message of result.messages) {
				console.error(`${file}:${message.line}:${message.column}: ${message.message}`)
				errors += message.severity === 2 ? 1 : 0
			}
	}
}
if (errors) process.exitCode = 1
else console.log(`PASS: ${modules} native template scripts have no undefined JavaScript variables.`)
