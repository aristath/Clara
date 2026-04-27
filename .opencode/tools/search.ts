import { tool } from "@opencode-ai/plugin"

const SEARXNG_URL = process.env.SEARXNG_URL ?? "http://localhost:8888"

export default tool({
  description: "Search the web via the local SearXNG instance. Returns titles, URLs, and snippets.",
  args: {
    query: tool.schema.string().describe("Search query"),
    count: tool.schema.number().optional().describe("Number of results to return (default 10)"),
  },
  async execute(args) {
    const n = args.count ?? 10
    const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(args.query)}&format=json`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`SearXNG returned ${res.status}`)
    const data = await res.json() as { results: { title: string; url: string; content?: string }[] }
    const results = data.results.slice(0, n)
    if (results.length === 0) return "No results found."
    return results
      .map((r, i) => `${i + 1}. **${r.title}**\n   ${r.url}\n   ${r.content ?? ""}`.trim())
      .join("\n\n")
  },
})
