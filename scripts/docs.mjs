import { readFile, readdir, writeFile, access } from "node:fs/promises"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { format, resolveConfig } from "prettier"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const write = process.argv.includes("--write")
const failures = []
const read = (path) => readFile(resolve(root, path), "utf8")

async function filesUnder(path) {
	const entries = await readdir(resolve(root, path), { withFileTypes: true })
	const lists = await Promise.all(
		entries.map((entry) => {
			const child = `${path}/${entry.name}`
			return entry.isDirectory() ? filesUnder(child) : [child]
		}),
	)
	return lists.flat().sort()
}

function source(path, text) {
	return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
}

function visit(node, fn) {
	fn(node)
	ts.forEachChild(node, (child) => visit(child, fn))
}

function property(node, name) {
	return node.properties.find(
		(p) =>
			ts.isPropertyAssignment(p) &&
			(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
			p.name.text === name,
	)?.initializer
}

// Keep the operator/Clara placeholder reference in step with the explicit registry.
const contextRegistry = []
visit(source("context-template.ts", await read("src/lib/server/chat/context-template.ts")), (node) => {
	if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== "CONTEXT_PLACEHOLDERS")
		return
	const value =
		node.initializer && ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer
	if (!value || !ts.isArrayLiteralExpression(value) || !value.elements.every(ts.isStringLiteral))
		throw new Error("Cannot read context placeholder registry")
	contextRegistry.push(...value.elements.map((entry) => entry.text))
})
const contextGuide = [...(await read("docs/context.md")).matchAll(/^### `\{\{([A-Z_]+)\}\}`/gm)].map(
	(match) => match[1],
)
if (!contextRegistry.length || JSON.stringify(contextRegistry.sort()) !== JSON.stringify(contextGuide.sort()))
	failures.push("docs/context.md placeholder headings must match CONTEXT_PLACEHOLDERS exactly")

const routes = []
for (const path of await filesUnder("src/server/routes/api")) {
	if (!path.endsWith("/route.ts")) continue
	const ast = source(path, await read(path))
	const methods = new Set()
	for (const statement of ast.statements) {
		if (!statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue
		if (ts.isFunctionDeclaration(statement) && statement.name) methods.add(statement.name.text)
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (ts.isIdentifier(declaration.name)) methods.add(declaration.name.text)
			}
		}
	}
	const handlers = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((method) => methods.has(method))
	if (!handlers.length) throw new Error(`No HTTP handlers found in ${path}`)
	routes.push({ path, route: `/${path.slice("src/server/routes/".length, -"/route.ts".length)}`, handlers })
}

const pipePath = "packages/clara-pipe/src/types.ts"
const pipeAst = source(pipePath, await read(pipePath))
const pipeOperations = new Map()
visit(pipeAst, (node) => {
	if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return
	if (!["PIPE_WRITE_OPS", "PIPE_RPC_METHODS"].includes(node.name.text)) return
	const initializer = node.initializer
	const array = initializer && ts.isAsExpression(initializer) ? initializer.expression : initializer
	if (!array || !ts.isArrayLiteralExpression(array) || !array.elements.every(ts.isStringLiteral)) {
		throw new Error(`Cannot extract ${node.name.text}; extend the docs extractor`)
	}
	pipeOperations.set(
		node.name.text,
		array.elements.map((entry) => entry.text),
	)
})
if (pipeOperations.size !== 2) throw new Error("Missing Pipe operation declarations")

const registryPath = "src/lib/server/tools/registry.ts"
const registry = source(registryPath, await read(registryPath))
const categories = new Map()
visit(registry, (node) => {
	if (!ts.isVariableDeclaration(node) || node.name.getText(registry) !== "toolCategories") return
	if (!node.initializer || !ts.isObjectLiteralExpression(node.initializer))
		throw new Error("Cannot read tool categories")
	for (const p of node.initializer.properties) {
		if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) {
			categories.set(p.name.getText(registry).replaceAll('"', ""), p.initializer.text)
		}
	}
})
const toolFiles = new Set()
for (const statement of registry.statements) {
	if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
	const specifier = statement.moduleSpecifier.text
	const bindings = statement.importClause?.namedBindings
	if (
		bindings &&
		ts.isNamedImports(bindings) &&
		bindings.elements.some((e) => /Tools$|getContextualToolDefinitions/.test(e.name.text))
	) {
		toolFiles.add(relative(root, resolve(root, dirname(registryPath), `${specifier}.ts`)))
	}
}
const manifest = JSON.parse(await read("data/himalaya/commands.json"))
const tools = new Map()
function addTool(name, path) {
	const previous = tools.get(name)
	if (previous && previous !== path) throw new Error(`Duplicate tool ${name}: ${previous}, ${path}`)
	tools.set(name, path)
}
for (const path of toolFiles) {
	const ast = source(path, await read(path))
	visit(ast, (node) => {
		if (
			path.endsWith("/goals.ts") &&
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "goalTool" &&
			ts.isStringLiteral(node.arguments[0])
		)
			addTool(node.arguments[0].text, path)
		if (ts.isObjectLiteralExpression(node)) {
			const name = property(node, "name")
			if (name && ts.isStringLiteral(name) && (property(node, "definition") || property(node, "parameters"))) {
				addTool(name.text, path)
			}
		}
		if (path.endsWith("/himalaya.ts") && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
			if (node.expression.text === "helper" && ts.isStringLiteral(node.arguments[0]))
				addTool(node.arguments[0].text, path)
			if (
				node.expression.text === "commandTool" &&
				node.arguments[0] &&
				ts.isObjectLiteralExpression(node.arguments[0])
			) {
				const name = property(node.arguments[0], "name")
				if (name && ts.isStringLiteral(name)) addTool(name.text, path)
			}
		}
	})
}
for (const command of manifest.commands) addTool(command.name, "src/lib/server/tools/himalaya.ts")
for (const name of categories.keys()) {
	if (!tools.has(name)) throw new Error(`Registry tool ${name} was not extracted; extend the docs extractor`)
}
const strings = JSON.parse(await read("data/llm-strings.json")).strings
const grouped = new Map()
for (const [name, path] of [...tools].sort(([a], [b]) => a.localeCompare(b))) {
	let category = categories.get(name)
	if (name.startsWith("himalaya_")) {
		category = "Email"
	}
	if (!category) throw new Error(`Unclassified tool ${name}; update registry toolCategories and the docs extractor`)
	if (typeof strings[`tools.${name}.description`] !== "string") throw new Error(`Missing description for ${name}`)
	if (!grouped.has(category)) grouped.set(category, [])
	grouped.get(category).push({ name, path })
}

async function generated(path, text) {
	const filepath = resolve(root, path)
	const expected = await format(text, { ...(await resolveConfig(filepath)), filepath })
	if (write) await writeFile(resolve(root, path), expected)
	else if ((await read(path).catch(() => "")) !== expected)
		failures.push(`${path}: stale or missing; run npm run docs:generate`)
}

await generated(
	"docs/api-routes.md",
	`# HTTP route inventory\n\nGenerated by [scripts/docs.mjs](../scripts/docs.mjs) from exported handlers under\n[src/server/routes/api](../src/server/routes/api). Regenerate with \`npm run docs:generate\`; do not edit this file by hand.\n\nThis is the complete route and method inventory, not an OpenAPI schema. [API Reference](api.md) explains authentication, streaming, and request contracts. Dynamic route segments use the source notation \`[id]\`; replace them with the actual identifier.\n\n${routes.length} route modules; ${routes.reduce((total, r) => total + r.handlers.length, 0)} method/path pairs.\n\n${[
		...new Set(routes.map((r) => r.route.split("/")[2])),
	]
		.map(
			(group) =>
				`## ${group}\n\n${routes
					.filter((r) => r.route.split("/")[2] === group)
					.map((r) => `- **${r.handlers.join(", ")}** \`${r.route}\` — [handler](../${r.path})`)
					.join("\n")}\n`,
		)
		.join("\n")}`,
)
await generated(
	"docs/tool-catalog.md",
	`# Built-in and contextual tool inventory\n\nGenerated by [scripts/docs.mjs](../scripts/docs.mjs) from the [registry](../${registryPath}), imported tool definitions, the [Himalaya manifest](../data/himalaya/commands.json), and [model-facing strings](../data/llm-strings.json). Regenerate with \`npm run docs:generate\`; do not edit this file by hand.\n\n${tools.size} operational tool names, including ${manifest.commands.length} native Himalaya commands. Contextual tools require the corresponding run capability, and permissions can remove tools from a run. Configured MCP children are discovered at runtime and are not included here. See [Tools](tools.md) for discovery, permissions, arguments, and execution behavior. Each definition link contains the input schema and implementation; descriptions are owned by \`data/llm-strings.json\`.\n\n${[
		...grouped,
	]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(
			([category, items]) =>
				`## ${category}\n\n${items.map(({ name, path }) => `- \`${name}\` — [definition](../${path})`).join("\n")}\n`,
		)
		.join("\n")}`,
)

await generated(
	"docs/pipe-methods.md",
	`# Pipe operation inventory\n\nGenerated by [scripts/docs.mjs](../scripts/docs.mjs) from [types.ts](../${pipePath}). Regenerate with \`npm run docs:generate\`; do not edit by hand.\n\nThis inventory lists every allowlisted operation name. Payload validation and dispatch belong to Core's [edge handlers](../src/lib/server/edge); use the [wire spec](../packages/clara-pipe/SPEC.md) and [transport guide](pipe.md) for framing, ownership, authentication, and recovery. RPC includes explicit privacy/focus actions, not only reads.\n\n\`session.compact\` and \`chatEmbeddings.index\` are retained for older clients and return HTTP 410; current clients do not expose these retired operations.\n\n## Durable writes\n\n${pipeOperations.get("PIPE_WRITE_OPS").length} operations from \`PIPE_WRITE_OPS\`. Use the idempotent write/outbox path.\n\n${pipeOperations
		.get("PIPE_WRITE_OPS")
		.map((name) => `- \`${name}\``)
		.join(
			"\n",
		)}\n\n## Bounded RPC\n\n${pipeOperations.get("PIPE_RPC_METHODS").length} methods from \`PIPE_RPC_METHODS\`. Privacy passwords deliberately bypass the durable outbox.\n\n${pipeOperations
		.get("PIPE_RPC_METHODS")
		.map((name) => `- \`${name}\``)
		.join("\n")}\n`,
)

const docs = (await filesUnder("docs")).filter((path) => path.endsWith(".md"))
const otherDocs = [
	"README.md",
	"SCRATCHPAD.md",
	"apps/clara-app/README.md",
	"apps/clara-app/PRODUCT.md",
	"apps/url-summarizer/README.md",
	"packages/clara-pipe/SPEC.md",
	"packages/clara-pipe/README.md",
	"packages/clara-shared/README.md",
]
const texts = new Map(await Promise.all([...docs, ...otherDocs].map(async (path) => [path, await read(path)])))
const index = texts.get("docs/README.md")
for (const path of docs) {
	if (path !== "docs/README.md" && !index.includes(`](${path.slice("docs/".length)})`))
		failures.push(`${path}: missing from docs/README.md`)
}
function withoutFences(text, path) {
	let fence = null
	const result = []
	for (const line of text.split("\n")) {
		const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
		if (marker && !fence) fence = marker[1]
		else if (marker && fence && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim())
			fence = null
		else if (!fence) result.push(line)
	}
	if (fence) failures.push(`${path}: unclosed Markdown code fence`)
	return result.join("\n")
}
function anchors(text) {
	const used = new Map()
	const ids = new Set()
	for (const line of text.split("\n")) {
		const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
		if (!heading) continue
		const base = heading[1]
			.toLowerCase()
			.replace(/[^\p{L}\p{N}_\-\s]/gu, "")
			.replace(/\s/g, "-")
		const count = used.get(base) ?? 0
		used.set(base, count + 1)
		ids.add(count ? `${base}-${count}` : base)
	}
	return ids
}
for (const [path, text] of texts) {
	const prose = withoutFences(text, path)
	for (const match of prose.matchAll(/!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)(?:\s+"[^"]*")?\)/g)) {
		const target = match[1].replace(/^<|>$/g, "")
		if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue
		const [filename, fragment] = target.split("#", 2)
		const absolute = filename
			? resolve(root, dirname(path), decodeURIComponent(filename.split("?")[0]))
			: resolve(root, path)
		try {
			await access(absolute)
			if (fragment && absolute.endsWith(".md")) {
				const linkedText = await readFile(absolute, "utf8")
				if (!anchors(withoutFences(linkedText, relative(root, absolute))).has(decodeURIComponent(fragment)))
					failures.push(`${path}: missing anchor ${target}`)
			}
		} catch {
			failures.push(`${path}: broken local link ${target}`)
		}
	}
}
if (failures.length) {
	console.error([...new Set(failures)].join("\n"))
	process.exitCode = 1
} else {
	console.log(
		`Documentation checks passed: ${texts.size} Markdown files, ${routes.length} routes, ${tools.size} tools; links, anchors, fences, navigation, and generated inventories.`,
	)
}
