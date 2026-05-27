const EXTENSION_LANGUAGES: Record<string, string> = {
	".bash": "shell",
	".c": "c",
	".cc": "cpp",
	".conf": "properties",
	".cpp": "cpp",
	".css": "css",
	".csv": "plaintext",
	".cxx": "cpp",
	".env": "properties",
	".go": "go",
	".h": "c",
	".hh": "cpp",
	".hpp": "cpp",
	".html": "html",
	".js": "javascript",
	".json": "json",
	".jsonl": "json",
	".jsx": "javascript",
	".log": "plaintext",
	".markdown": "markdown",
	".md": "markdown",
	".mjs": "javascript",
	".mts": "typescript",
	".py": "python",
	".rs": "rust",
	".sh": "shell",
	".svg": "xml",
	".svelte": "html",
	".toml": "toml",
	".ts": "typescript",
	".tsx": "typescript",
	".txt": "plaintext",
	".xml": "xml",
	".yaml": "yaml",
	".yml": "yaml",
}

const FILENAME_LANGUAGES: Record<string, string> = {
	dockerfile: "dockerfile",
}

const LANGUAGE_LABELS: Record<string, string> = {
	cpp: "C++",
	css: "CSS",
	dockerfile: "Dockerfile",
	go: "Go",
	html: "HTML",
	javascript: "JavaScript",
	json: "JSON",
	markdown: "Markdown",
	plaintext: "Plain text",
	properties: "Properties",
	python: "Python",
	rust: "Rust",
	shell: "Shell",
	sql: "SQL",
	toml: "TOML",
	typescript: "TypeScript",
	xml: "XML",
	yaml: "YAML",
}

export function editorLanguageForPath(path: string, fallback = "plaintext"): string {
	const name = path.split("/").filter(Boolean).pop() ?? path
	const normalizedName = name.toLowerCase()
	const exact = FILENAME_LANGUAGES[normalizedName]
	if (exact) return exact
	const extension = extensionForName(normalizedName)
	return extension ? EXTENSION_LANGUAGES[extension] ?? fallback : fallback
}

export function editorLanguageLabel(language: string): string {
	const normalized = language.trim().toLowerCase() || "plaintext"
	return LANGUAGE_LABELS[normalized] ?? normalized.replace(/(^|-)([a-z])/g, (_, prefix: string, letter: string) => `${prefix}${letter.toUpperCase()}`)
}

function extensionForName(name: string): string {
	const index = name.lastIndexOf(".")
	if (index <= 0) return ""
	return name.slice(index)
}
