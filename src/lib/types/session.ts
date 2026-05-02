import type { MessageContent } from './chat'

export interface Session {
  id: string
  name: string
  created_at: number
  updated_at: number
  agent_id: string | null
  archived_at?: number | null
}

export interface Message {
  id: number
  session_id: string
  role: 'user' | 'assistant'
  content: MessageContent
  created_at: number
}
