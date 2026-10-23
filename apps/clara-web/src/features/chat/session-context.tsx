import { errorMessage, type ChatBrain, type SessionRow } from "@clara/shared"
import { notifications } from "@mantine/notifications"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react"
import { clara } from "@/client"
import { useVoiceFocus } from "./use-voice-focus"
import { queryKeys } from "@/query-keys"
import { readStoredActiveSessionId, writeStoredActiveSessionId } from "@/session-storage"

export type SessionScope = "active" | "archived"
type SessionPatch = Parameters<typeof clara.sessions.update>[1]

export interface SessionStore {
	voiceFocus: ReturnType<typeof useVoiceFocus>
	sessions: SessionRow[]
	isLoading: boolean
	isError: boolean
	error: unknown
	refetch: () => void
	scope: SessionScope
	setScope: (scope: SessionScope) => void
	archivedMode: boolean
	selectedId: string | null
	activeId: string | null
	activeSession: SessionRow | null
	selectSession: (id: string) => void
	clearSelection: () => void
	create: () => Promise<SessionRow>
	isCreating: boolean
	rename: (id: string, name: string) => Promise<SessionRow>
	setVoice: (id: string, patch: Pick<SessionPatch, "listening_mode">) => Promise<SessionRow>
	setAdvancedTools: (id: string, enabled: boolean) => Promise<SessionRow>
	setChatBrain: (id: string, brain: ChatBrain) => Promise<SessionRow>
	setReasoningEffort: (id: string, effort: string | null) => Promise<SessionRow>
	setArchived: (id: string, archived: boolean) => Promise<SessionRow>
	markPrivate: (id: string, password: string) => Promise<SessionRow>
	makePublic: (id: string) => Promise<SessionRow>
	unlock: (id: string, password: string) => Promise<SessionRow>
	lock: (id: string) => Promise<SessionRow>
	remove: (id: string) => Promise<void>
	isMutating: boolean
	setPollingPaused: (paused: boolean) => void
}

const SessionContext = createContext<SessionStore | null>(null)

function addOrReplaceSession(sessions: SessionRow[], session: SessionRow): SessionRow[] {
	return [session, ...sessions.filter((item) => item.id !== session.id)]
}

export function SessionProvider({ children }: { children: ReactNode }) {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(() => readStoredActiveSessionId())
	const [scope, setScopeState] = useState<SessionScope>("active")
	const [pollingPaused, setPollingPaused] = useState(false)
	const archivedMode = scope === "archived"

	const activeSessionsQuery = useQuery({
		queryKey: queryKeys.sessions.list(false),
		queryFn: () => clara.sessions.list(false),
		refetchInterval: pollingPaused ? false : 15_000,
	})
	const archivedSessionsQuery = useQuery({
		queryKey: queryKeys.sessions.list(true),
		queryFn: () => clara.sessions.list(true),
		enabled: archivedMode,
		refetchInterval: archivedMode && !pollingPaused ? 15_000 : false,
	})
	const sessionsQuery = archivedMode ? archivedSessionsQuery : activeSessionsQuery
	const listeningSession = activeSessionsQuery.data?.find(
		(item) => !item.locked && !item.archived_at && item.listening_mode && item.listening_mode !== "disabled",
	)
	// The listening chat stays selected when browsing other chats or screens.
	// Visibility and the existing lease still control microphone presence.
	const voiceFocus = useVoiceFocus(listeningSession?.id ?? null)

	const sessions = useMemo(() => sessionsQuery.data ?? [], [sessionsQuery.data])
	const activeId =
		selectedId && sessions.some((session) => session.id === selectedId) ? selectedId : (sessions[0]?.id ?? null)
	const activeSession = sessions.find((session) => session.id === activeId) ?? null

	useEffect(() => {
		if (!archivedMode) writeStoredActiveSessionId(activeId)
	}, [activeId, archivedMode])

	function setScope(next: SessionScope) {
		setScopeState(next)
		setSelectedId(next === "active" ? readStoredActiveSessionId() : null)
	}

	function selectSession(id: string) {
		setSelectedId(id)
		if (!archivedMode) writeStoredActiveSessionId(id)
	}

	function clearSelection() {
		setSelectedId(null)
	}

	const createMutation = useMutation({
		mutationFn: () => clara.sessions.create(),
		onSuccess: (session) => {
			queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(false), (current = []) => [
				session,
				...current,
			])
			setScopeState("active")
			setSelectedId(session.id)
		},
	})

	const updateMutation = useMutation({
		mutationFn: ({ id, patch }: { id: string; patch: SessionPatch }) => clara.sessions.update(id, patch),
		onSuccess: async (session, variables) => {
			if ("archived" in variables.patch) {
				queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(false), (current = []) =>
					variables.patch.archived
						? current.filter((item) => item.id !== session.id)
						: addOrReplaceSession(current, session),
				)
				queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(true), (current = []) =>
					variables.patch.archived
						? addOrReplaceSession(current, session)
						: current.filter((item) => item.id !== session.id),
				)
				if (variables.id === activeId) {
					if (variables.patch.archived) setSelectedId(null)
					else {
						setScopeState("active")
						setSelectedId(session.id)
					}
				}
			} else {
				for (const archived of [false, true]) {
					queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(archived), (current = []) =>
						current.map((item) =>
							item.id === session.id
								? session
								: variables.patch.listening_mode && variables.patch.listening_mode !== "disabled"
									? { ...item, listening_mode: "disabled" }
									: item,
						),
					)
				}
			}
			await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		},
		onError: (error) =>
			notifications.show({ color: "red", title: "Session update failed", message: errorMessage(error) }),
	})

	const deleteMutation = useMutation({
		mutationFn: (id: string) => clara.sessions.delete(id),
		onSuccess: async (_result, id) => {
			for (const archived of [false, true]) {
				queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(archived), (current = []) =>
					current.filter((session) => session.id !== id),
				)
			}
			if (id === activeId) setSelectedId(null)
			queryClient.removeQueries({ queryKey: queryKeys.sessions.messages(id) })
			await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		},
		onError: (error) => notifications.show({ color: "red", title: "Delete failed", message: errorMessage(error) }),
	})

	const privacyMutation = useMutation({
		mutationFn: (input: { id: string; action: "private" | "public" | "unlock" | "lock"; password?: string }) => {
			switch (input.action) {
				case "private":
					return clara.sessions.markPrivate(input.id, input.password ?? "")
				case "public":
					return clara.sessions.makePublic(input.id)
				case "unlock":
					return clara.sessions.unlock(input.id, input.password ?? "")
				case "lock":
					return clara.sessions.lock(input.id)
			}
		},
		onSuccess: async (updated) => {
			for (const archived of [false, true]) {
				queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(archived), (current = []) =>
					current.map((item) => (item.id === updated.id ? updated : item)),
				)
			}
			if (updated.locked) queryClient.removeQueries({ queryKey: queryKeys.sessions.messages(updated.id) })
			await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		},
	})

	const store: SessionStore = {
		voiceFocus,
		sessions,
		isLoading: sessionsQuery.isLoading,
		isError: sessionsQuery.isError,
		error: sessionsQuery.error,
		refetch: () => void sessionsQuery.refetch(),
		scope,
		setScope,
		archivedMode,
		selectedId,
		activeId,
		activeSession,
		selectSession,
		clearSelection,
		create: () => createMutation.mutateAsync(),
		isCreating: createMutation.isPending,
		rename: (id, name) => updateMutation.mutateAsync({ id, patch: { name } }),
		setVoice: (id, patch) => updateMutation.mutateAsync({ id, patch }),
		setAdvancedTools: (id, enabled) =>
			updateMutation.mutateAsync({ id, patch: { advanced_tools_enabled: enabled } }),
		setChatBrain: (id, brain) => updateMutation.mutateAsync({ id, patch: { chat_brain: brain } }),
		setReasoningEffort: (id, effort) => updateMutation.mutateAsync({ id, patch: { reasoning_effort: effort } }),
		setArchived: (id, archived) => updateMutation.mutateAsync({ id, patch: { archived } }),
		markPrivate: (id, password) => privacyMutation.mutateAsync({ id, action: "private", password }),
		makePublic: (id) => privacyMutation.mutateAsync({ id, action: "public" }),
		unlock: (id, password) => privacyMutation.mutateAsync({ id, action: "unlock", password }),
		lock: (id) => privacyMutation.mutateAsync({ id, action: "lock" }),
		remove: (id) => deleteMutation.mutateAsync(id).then(() => undefined),
		isMutating:
			updateMutation.isPending ||
			deleteMutation.isPending ||
			createMutation.isPending ||
			privacyMutation.isPending,
		setPollingPaused,
	}

	return <SessionContext.Provider value={store}>{children}</SessionContext.Provider>
}

export function useSessions(): SessionStore {
	const store = useContext(SessionContext)
	if (!store) throw new Error("useSessions must be used within a SessionProvider")
	return store
}
