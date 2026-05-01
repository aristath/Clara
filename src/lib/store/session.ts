import { writable } from 'svelte/store'
import type { Message } from '$lib/types/session'
import type { MessageContent } from '$lib/types/chat'

export interface SessionRow {
  id: string
  name: string
  created_at: number
  updated_at: number
  agent_id: string | null
  latest_message?: string | null
}

export interface SessionStore {
  sessions: SessionRow[]
  activeId: string | null
}

const ACTIVE_KEY = 'assistant.activeSessionId'

function createSessionStore() {
  const { subscribe, set, update } = writable<SessionStore>({ sessions: [], activeId: null })

  // Persist `activeId` to localStorage so the last-active chat survives reloads.
  let lastActiveId: string | null = null
  subscribe((state) => {
    if (state.activeId === lastActiveId) return
    lastActiveId = state.activeId
    if (typeof localStorage === 'undefined') return
    if (state.activeId) localStorage.setItem(ACTIVE_KEY, state.activeId)
    else localStorage.removeItem(ACTIVE_KEY)
  })

  async function load() {
    const res = await fetch('/api/sessions')
    if (!res.ok) return
    const sessions: SessionRow[] = await res.json()
    if (sessions.length > 0) {
      const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(ACTIVE_KEY) : null
      const activeId = stored && sessions.some((s) => s.id === stored) ? stored : sessions[0].id
      set({ sessions, activeId })
    } else {
      await create()
    }
  }

  async function create(name?: string) {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    if (!res.ok) return
    const session: SessionRow = await res.json()
    update((state) => ({
      sessions: [session, ...state.sessions],
      activeId: session.id,
    }))
    return session
  }

  async function remove(id: string) {
    const res = await fetch(`/api/sessions/${id}`, { method: 'DELETE' })
    if (!res.ok) return
    update((state) => {
      const remaining = state.sessions.filter((s) => s.id !== id)
      return {
        sessions: remaining,
        activeId: state.activeId === id
          ? (remaining[0]?.id ?? null)
          : state.activeId,
      }
    })
  }

  async function rename(id: string, name: string) {
    const res = await fetch(`/api/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    if (!res.ok) return
    const session: SessionRow = await res.json()
    update((state) => ({
      ...state,
      sessions: state.sessions.map((s) => s.id === id ? { ...s, name, updated_at: session.updated_at } : s),
    }))
  }

  async function updateAgent(id: string, agent_id: string | null) {
    const res = await fetch(`/api/sessions/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id }),
    })
    if (!res.ok) return
    const session: SessionRow = await res.json()
    update((state) => ({
      ...state,
      sessions: state.sessions.map((s) => s.id === id ? { ...s, agent_id: session.agent_id, updated_at: session.updated_at } : s),
    }))
  }

  async function loadMessages(id: string): Promise<Message[]> {
    const res = await fetch(`/api/sessions/${id}/messages`)
    if (!res.ok) return []
    return res.json()
  }

  async function appendMessage(id: string, role: string, content: MessageContent | string): Promise<{ id: number; created_at: number } | null> {
    const res = await fetch(`/api/sessions/${id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, content }),
    })
    if (!res.ok) {
      console.error(`Failed to persist ${role} message for session ${id}:`, await res.text())
      return null
    }
    return res.json()
  }

  async function replaceMessages(id: string, msgs: { role: string; content: MessageContent | string }[]) {
    const res = await fetch(`/api/sessions/${id}/messages`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: msgs }),
    })
    if (!res.ok) {
      console.error(`Failed to replace messages for session ${id}:`, await res.text())
    }
  }

  return {
    subscribe,
    update,
    load,
    create,
    remove,
    rename,
    updateAgent,
    loadMessages,
    appendMessage,
    replaceMessages,
  }
}

export const sessionStore: ReturnType<typeof createSessionStore> = createSessionStore()
