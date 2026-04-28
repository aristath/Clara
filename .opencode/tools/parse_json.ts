import { tool } from "@opencode-ai/plugin"

/**
 * Fetch JSON from a localhost URL and extract a single field from every element of an array.
 *
 * Security: Only allows http://localhost and https://localhost URLs (SSRF protection).
 */
export default tool({
  description:
    'Fetch JSON from a localhost URL and extract a single field from every element of an array. E.g., extract "symbol" from every element of the "securities" array. Only works with http://localhost or https://localhost URLs.',
  args: {
    url: tool.schema.string().describe(
      'The URL to fetch JSON from (must be http://localhost or https://localhost)'
    ),
    array: tool.schema.string().describe('The name of the top-level array in the JSON (e.g., "securities")'),
    field: tool.schema.string().describe('The field name to extract from each element (e.g., "symbol")'),
  },
  async execute(args: { url: string; array: string; field: string }) {
    // SSRF protection: validate URL
    const validation = validateUrl(args.url)
    if (!validation) {
      return 'ERROR: URL must be http://localhost or https://localhost'
    }

    try {
      // Step 1: Fetch JSON from URL with timeout
      const controller = new AbortController()
      const timeoutId = setTimeout(() => controller.abort(), 10000)

      const response = await fetch(args.url, { signal: controller.signal })
      clearTimeout(timeoutId)

      if (!response.ok) {
        return `ERROR: HTTP ${response.status} from ${args.url}`
      }

      const body = await response.text()

      // Step 2: Parse JSON
      let data: any
      try {
        data = JSON.parse(body)
      } catch {
        return 'ERROR: Response is not valid JSON'
      }

      // Step 3: Extract field from array elements
      // Handle two cases:
      // 1. Top-level IS an array: [...] → extract field from each element
      // 2. Top-level is an object: { arrayName: [...] } → extract field from each element of named array
      let arr: any[]
      if (Array.isArray(data)) {
        arr = data
      } else {
        arr = data?.[args.array]
        if (!Array.isArray(arr)) {
          return ''
        }
      }

      const results = arr
        .map((item: any) => {
          const value = item?.[args.field]
          if (value === null || value === undefined) {
            return null
          }
          if (typeof value === 'object') {
            return null
          }
          return String(value)
        })
        .filter((v: any): v is string => v !== null)

      // Step 4: Format results
      if (results.length === 0) {
        return ''
      }
      return results.join('\n')
    } catch {
      return 'ERROR: Failed to parse JSON'
    }
  },
})

/**
 * Validate URL for SSRF protection.
 * Only allows http://localhost and https://localhost URLs.
 */
function validateUrl(url: string): { protocol: string; hostname: string } | null {
  try {
    const parsed = new URL(url)

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }

    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return null
    }

    return {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
    }
  } catch {
    return null
  }
}
