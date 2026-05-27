import {
	ActionIcon,
	Badge,
	Button,
	Card,
	Group,
	Modal,
	ScrollArea,
	SimpleGrid,
	Stack,
	Text,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core"
import { notifications } from "@mantine/notifications"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, ArchiveRestore, Pencil, RefreshCw, Trash2 } from "lucide-react"
import { clara } from "../client"
import { ErrorPane, LoadingPane } from "../components/DataState"
import { displayText, errorMessage, formatDateTime, normalizeContent, type Message, type ReactionType, type SessionRow } from "@clara/shared"
import { type FormEvent, useEffect, useMemo, useState } from "react"
import { queryKeys } from "../query-keys"
import { readStoredActiveSessionId, writeStoredActiveSessionId } from "../session-storage"

type SessionPatch = Parameters<typeof clara.sessions.update>[1]

export function ArchiveSessions() {
	return <Sessions archived />
}

export function Sessions({ archived = false }: { archived?: boolean }) {
	const queryClient = useQueryClient()
	const [selectedId, setSelectedId] = useState<string | null>(() => archived ? null : readStoredActiveSessionId())
	const [renameTarget, setRenameTarget] = useState<SessionRow | null>(null)
	const [renameValue, setRenameValue] = useState("")
	const [deleteTarget, setDeleteTarget] = useState<SessionRow | null>(null)
		const sessionsQuery = useQuery({
			queryKey: queryKeys.sessions.list(archived),
			queryFn: () => clara.sessions.list(archived),
			refetchInterval: 20_000,
		})
	const sessions = sessionsQuery.data ?? []
	const activeId = selectedId && sessions.some((session) => session.id === selectedId)
		? selectedId
		: sessions[0]?.id ?? null
	const messagesQuery = useQuery({
		queryKey: queryKeys.sessions.messages(activeId),
		queryFn: () => activeId ? loadSessionMessages(activeId) : Promise.resolve({ messages: [], reactions: {} }),
		enabled: Boolean(activeId),
	})
	const createReplacementSession = useMutation({
		mutationFn: () => clara.sessions.create(),
		onSuccess: (session) => {
			queryClient.setQueryData<SessionRow[]>(queryKeys.sessions.list(false), (current = []) => [session, ...current])
			setSelectedId(session.id)
		},
		onError: (error) => notifications.show({
			color: "red",
			title: "Session create failed",
			message: errorMessage(error),
		}),
	})
	const updateSession = useMutation({
		mutationFn: ({ id, patch }: { id: string; patch: SessionPatch }) => clara.sessions.update(id, patch),
		onSuccess: (_session, variables) => {
			if ("archived" in variables.patch && variables.id === activeId) {
				if (shouldCreateReplacement(variables.id)) {
					createReplacementSession.mutate()
				} else {
					setSelectedId(null)
				}
			}
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		},
		onError: (error) => notifications.show({
			color: "red",
			title: "Session update failed",
			message: errorMessage(error),
		}),
	})
	const deleteSession = useMutation({
		mutationFn: (id: string) => clara.sessions.delete(id),
		onSuccess: (_result, id) => {
			if (id === activeId) {
				if (shouldCreateReplacement(id)) {
					createReplacementSession.mutate()
				} else {
					setSelectedId(null)
				}
			}
			setDeleteTarget(null)
			queryClient.removeQueries({ queryKey: queryKeys.sessions.messages(id) })
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
		},
		onError: (error) => notifications.show({
			color: "red",
			title: "Delete failed",
			message: errorMessage(error),
		}),
	})

	useEffect(() => {
		if (!archived) writeStoredActiveSessionId(activeId)
	}, [activeId, archived])

	if (sessionsQuery.isLoading) return <LoadingPane label="Loading sessions" />
	if (sessionsQuery.isError) return <ErrorPane error={sessionsQuery.error} onRetry={() => void sessionsQuery.refetch()} />

	const active = sessions.find((session) => session.id === activeId) ?? null
	const busy = updateSession.isPending || deleteSession.isPending || createReplacementSession.isPending

	function openRename(session: SessionRow) {
		setRenameTarget(session)
		setRenameValue(session.name)
	}

	function submitRename(event: FormEvent) {
		event.preventDefault()
		const target = renameTarget
		const name = renameValue.trim()
		if (!target || !name) return
		if (name === target.name) {
			setRenameTarget(null)
			return
		}
		updateSession.mutate(
			{ id: target.id, patch: { name } },
			{
				onSuccess: () => setRenameTarget(null),
			},
		)
	}

		function toggleArchive(session: SessionRow) {
			updateSession.mutate({ id: session.id, patch: { archived: !archived } })
		}

		function confirmDelete() {
			if (deleteTarget) deleteSession.mutate(deleteTarget.id)
		}

		function shouldCreateReplacement(id: string): boolean {
			return !archived && id === activeId && sessions.filter((session) => session.id !== id).length === 0
		}

	return (
		<Stack gap="md" className="fill">
			<Group justify="space-between">
				<div>
					<Title order={1}>{archived ? "Archive" : "Sessions"}</Title>
					<Text c="dimmed" size="sm">
						{sessions.length} {archived ? "archived" : "active"} chat sessions
					</Text>
				</div>
				<Tooltip label="Refresh sessions">
					<ActionIcon
						aria-label="Refresh sessions"
						onClick={() => void sessionsQuery.refetch()}
						variant="light"
					>
						<RefreshCw size={16} />
					</ActionIcon>
				</Tooltip>
			</Group>

			<SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" className="split-grid">
				<Card className="panel scroll-panel">
					<ScrollArea h="100%">
						<Stack gap="xs">
							{sessions.map((session) => (
								<SessionButton
									key={session.id}
									session={session}
									active={session.id === activeId}
									archived={archived}
									disabled={busy}
									onClick={() => setSelectedId(session.id)}
									onRename={() => openRename(session)}
									onArchiveToggle={() => toggleArchive(session)}
									onDelete={() => setDeleteTarget(session)}
								/>
							))}
							{sessions.length === 0 ? (
								<div className="empty-state compact">
									<Text fw={800}>{archived ? "Archive is empty" : "No sessions"}</Text>
									<Text c="dimmed" size="sm">
										{archived ? "Archived chats will appear here." : "Create a chat session to populate this view."}
									</Text>
								</div>
							) : null}
						</Stack>
					</ScrollArea>
				</Card>

				<Card className="panel scroll-panel">
					{active ? (
						<Stack gap="md" h="100%">
							<Group justify="space-between" align="flex-start">
								<div>
									<Title order={2}>{active.name}</Title>
									<Text size="xs" c="dimmed">{active.id}</Text>
								</div>
								<Badge variant="light">{active.agent_id ?? "default"}</Badge>
							</Group>
							<ScrollArea className="message-scroll">
								<Stack gap="sm">
									{messagesQuery.isLoading ? <LoadingPane label="Loading messages" /> : null}
									{messagesQuery.data?.messages.map((message) => <MessageRow key={message.id} message={message} />)}
								</Stack>
							</ScrollArea>
						</Stack>
					) : (
						<Text c="dimmed" size="sm">No session selected.</Text>
					)}
				</Card>
			</SimpleGrid>

			<Modal opened={Boolean(renameTarget)} onClose={() => setRenameTarget(null)} title="Rename session">
				<form onSubmit={submitRename}>
					<Stack gap="sm">
						<TextInput
							aria-label="Session name"
							value={renameValue}
							onChange={(event) => setRenameValue(event.currentTarget.value)}
							autoFocus
						/>
						<Group justify="flex-end">
							<Button variant="subtle" onClick={() => setRenameTarget(null)}>Cancel</Button>
							<Button type="submit" loading={updateSession.isPending} disabled={!renameValue.trim()}>
								Save
							</Button>
						</Group>
					</Stack>
				</form>
			</Modal>

			<Modal opened={Boolean(deleteTarget)} onClose={() => setDeleteTarget(null)} title="Delete session">
				<Stack gap="md">
					<Text size="sm">
						Delete <strong>{deleteTarget?.name}</strong>? This removes the session and its messages.
					</Text>
					<Group justify="flex-end">
						<Button variant="subtle" onClick={() => setDeleteTarget(null)}>Cancel</Button>
						<Button color="red" leftSection={<Trash2 size={15} />} loading={deleteSession.isPending} onClick={confirmDelete}>
							Delete
						</Button>
					</Group>
				</Stack>
			</Modal>
		</Stack>
	)
}

function SessionButton({
	session,
	active,
	archived,
	disabled,
	onClick,
	onRename,
	onArchiveToggle,
	onDelete,
}: {
	session: SessionRow
	active: boolean
	archived: boolean
	disabled: boolean
	onClick: () => void
	onRename: () => void
	onArchiveToggle: () => void
	onDelete: () => void
}) {
	return (
		<div
			className={active ? "list-row active" : "list-row"}
			onClick={disabled ? undefined : onClick}
			onKeyDown={(event) => {
				if (!disabled && (event.key === "Enter" || event.key === " ")) onClick()
			}}
			role="button"
			tabIndex={disabled ? -1 : 0}
			aria-disabled={disabled}
		>
			<Group justify="space-between" wrap="nowrap">
				<div className="session-row-main">
					<Text size="sm" fw={700}>{session.name}</Text>
					<Text size="xs" c="dimmed" lineClamp={1}>{session.latest_message ?? "empty"}</Text>
				</div>
				<Group gap={5} wrap="nowrap" className="session-actions" onClick={(event) => event.stopPropagation()}>
					<Badge variant="light" color={session.agent_id ? "teal" : "gray"}>{session.agent_id ?? "base"}</Badge>
					<Tooltip label="Rename">
						<ActionIcon aria-label="Rename session" size="sm" variant="subtle" disabled={disabled} onClick={onRename}>
							<Pencil size={14} />
						</ActionIcon>
					</Tooltip>
					<Tooltip label={archived ? "Unarchive" : "Archive"}>
						<ActionIcon
							aria-label={archived ? "Unarchive session" : "Archive session"}
							size="sm"
							variant="subtle"
							disabled={disabled}
							onClick={onArchiveToggle}
						>
							{archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
						</ActionIcon>
					</Tooltip>
					<Tooltip label="Delete">
						<ActionIcon aria-label="Delete session" size="sm" variant="subtle" color="red" disabled={disabled} onClick={onDelete}>
							<Trash2 size={14} />
						</ActionIcon>
					</Tooltip>
				</Group>
			</Group>
		</div>
	)
}

function MessageRow({ message }: { message: Message }) {
	const content = useMemo(() => displayText(normalizeContent(message.content)), [message.content])
	return (
		<div className={`message-row ${message.role}`}>
			<Group gap="xs" mb={4}>
				<Badge size="xs" color={message.role === "assistant" ? "teal" : "orange"}>{roleLabel(message.role)}</Badge>
				<Text size="xs" c="dimmed">{formatDateTime(message.created_at, "unknown")}</Text>
			</Group>
			<Text size="sm" className="pre-wrap">{content || "(empty)"}</Text>
		</div>
	)
}

async function loadSessionMessages(sessionId: string): Promise<{ messages: Message[]; reactions: Record<number, ReactionType> }> {
	const [messages, reactions] = await Promise.all([
		clara.sessions.messages(sessionId),
		clara.sessions.reactions(sessionId),
	])
	return { messages, reactions }
}

function roleLabel(role: Message["role"]): string {
	return role === "assistant" ? "Clara" : "You"
}
