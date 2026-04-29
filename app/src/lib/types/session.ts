export interface Session {
  id: string
  name: string
  created_at: number
  updated_at: number
  agent_id: string | null
}

export interface Message {
  id: number
  session_id: string
  role: 'user' | 'assistant'
  content: string
  created_at: number
}
