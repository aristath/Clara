import type { Plugin } from "@opencode-ai/plugin"
import { readdir, readFile, writeFile, access, unlink } from "node:fs/promises"
import { join } from "node:path"
import matter from "gray-matter"
import cron from "node-cron"

const SESSIONS_FILE = ".opencode/sessions.json"
const RESTART_FLAG  = ".opencode/.restart-pending"

export const AssistantPlugin: Plugin = async ({ client, $, directory }) => {

  // ── Logging ──────────────────────────────────────────────────────────────

  function log(level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) {
    void client.app.log({ body: { service: "assistant", level, message, ...(extra ? { extra } : {}) } })
  }

  // ── Session map ──────────────────────────────────────────────────────────
  // Persists workflow-slug → session-id to disk so sessions survive restarts.

  const sessionMap: Record<string, string> = await (async () => {
    try { return JSON.parse(await readFile(join(directory, SESSIONS_FILE), "utf-8")) }
    catch { return {} }
  })()

  async function saveSessionMap() {
    await writeFile(join(directory, SESSIONS_FILE), JSON.stringify(sessionMap, null, 2))
  }

  async function resolveSession(slug: string): Promise<string> {
    const existing = sessionMap[slug]
    if (existing) {
      const list = await client.session.list()
      if ((list.data ?? []).some((s: any) => s.id === existing)) return existing
    }
    const result = await client.session.create()
    const id = result.data.id
    sessionMap[slug] = id
    await saveSessionMap()
    return id
  }

  // ── Workflow loader ──────────────────────────────────────────────────────

  async function loadWorkflows() {
    const dir = join(directory, "workflows")
    try {
      const files = (await readdir(dir)).filter(f => f.endsWith(".md"))
      return Promise.all(files.map(async f => {
        const { data, content } = matter(await readFile(join(dir, f), "utf-8"))
        return {
          slug:    f.slice(0, -3),
          title:   (data.title   ?? f)     as string,
          cron:    (data.cron    ?? null)   as string | null,
          enabled: (data.enabled ?? false)  as boolean,
          body:    content.trim(),
        }
      }))
    } catch { return [] }
  }

  // ── Scheduler ────────────────────────────────────────────────────────────

  const jobs = new Map<string, cron.ScheduledTask>()

  async function reschedule() {
    jobs.forEach(j => j.stop())
    jobs.clear()
    const workflows = await loadWorkflows()
    for (const wf of workflows) {
      if (!wf.enabled || !wf.cron || !cron.validate(wf.cron)) continue
      jobs.set(wf.slug, cron.schedule(wf.cron, async () => {
        try {
          const sessionId = await resolveSession(wf.slug)
          await client.session.promptAsync({
            path: { id: sessionId },
            body: { parts: [{ type: "text", text: wf.body }] },
          })
          log("info", `workflow started: ${wf.slug}`)
        } catch (err: any) {
          log("error", `workflow failed to start: ${wf.slug}`, { error: err.message })
        }
      }))
    }
    log("info", `scheduled ${jobs.size} workflow(s)`)
  }

  // ── Restart queue ────────────────────────────────────────────────────────
  // primitive-builder writes RESTART_FLAG when it has written new files.
  // We restart only when all workflow sessions are idle.

  const runningSessions = new Set<string>()

  async function checkRestart() {
    const workflowSessionIds = new Set(Object.values(sessionMap))
    const anyActive = [...runningSessions].some(id => workflowSessionIds.has(id))
    if (anyActive) return
    try {
      await access(join(directory, RESTART_FLAG))
    } catch { return /* flag absent — nothing to do */ }
    log("info", "all workflow sessions idle — restarting to load new primitives")
    await unlink(join(directory, RESTART_FLAG)).catch(() => {})
    await $`systemctl restart --user opencode`
  }

  // ── qmd embed ────────────────────────────────────────────────────────────
  // Debounced: runs once after wiki file writes settle (not once per file).

  let embedTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleEmbed() {
    if (embedTimer) clearTimeout(embedTimer)
    embedTimer = setTimeout(async () => {
      embedTimer = null
      try {
        await $`PATH=/home/aristath/.npm-global/bin:$PATH qmd embed`
        log("info", "qmd embed completed")
      } catch (err: any) {
        log("error", "qmd embed failed", { error: err.message })
      }
    }, 5000)
  }

  // ── Init ─────────────────────────────────────────────────────────────────

  await reschedule()
  await unlink(join(directory, RESTART_FLAG)).catch(() => {})
  log("info", "assistant plugin ready")

  // ── Hooks ────────────────────────────────────────────────────────────────

  return {
    "session.status": async ({ session }: any) => {
      if (session.status === "running") runningSessions.add(session.id)
      else runningSessions.delete(session.id)
    },

    "session.idle": async ({ session }: any) => {
      runningSessions.delete(session.id)
      await checkRestart()
    },

    "session.error": async ({ session }: any) => {
      runningSessions.delete(session.id)
      log("error", `session error`, { sessionId: session.id })
      await checkRestart()
    },

    "file.watcher.updated": async ({ path }: any) => {
      if (path.startsWith(join(directory, "workflows"))) await reschedule()
      if (path.startsWith(join(directory, "wiki"))) scheduleEmbed()
    },

    "experimental.session.compacting": async (_input: any, output: any) => {
      // TODO: read the wiki page relevant to this session's workflow and inject it
      // const page = await readWikiPage(sessionToWorkflow[_input.session.id])
      // if (page) output.context.push(page)
    },
  }
}
