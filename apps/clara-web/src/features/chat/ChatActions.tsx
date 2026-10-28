import type { ChatBrain } from "@clara/shared"
import { Box, Select, Tooltip } from "@mantine/core"
import {
	BrainCircuit,
	Archive,
	ArchiveRestore,
	ScanText,
	Eraser,
	MessageSquarePlus,
	Mic,
	MicOff,
	Lock,
	LockOpen,
	Shield,
	MoreVertical,
	Pencil,
	Settings2,
	Trash2,
	Wrench,
} from "lucide-react"
import { IconButton, Menu } from "@/ui"

export interface ChatActionsProps {
	chatBrain: ChatBrain
	chatBrainDisabled: boolean
	onChatBrainToggle: () => void
	reasoningLevels: string[]
	reasoningEffort?: string
	reasoningDisabled: boolean
	onReasoningChange: (effort: string) => void
	listening: boolean
	listeningDisabled: boolean
	onListeningToggle: () => void
	advancedToolsEnabled: boolean
	advancedToolsDisabled: boolean
	onAdvancedToolsToggle: () => void
	hasActiveSession: boolean
	archived: boolean
	disabled: boolean
	onNewChat: () => void
	onRename: () => void
	onClear: () => void
	onOpenSettings: () => void
	onInspectContext: () => void
	onArchiveToggle: () => void
	onDelete: () => void
	private: boolean
	locked: boolean
	onMakePrivate: () => void
	onMakePublic: () => void
	onUnlock: () => void
	onLock: () => void
}

/** Floating cluster over the transcript: start a new chat, or manage this one. */
export function ChatActions({
	chatBrain,
	chatBrainDisabled,
	onChatBrainToggle,
	reasoningLevels,
	reasoningEffort,
	reasoningDisabled,
	onReasoningChange,
	listening,
	listeningDisabled,
	onListeningToggle,
	advancedToolsEnabled,
	advancedToolsDisabled,
	onAdvancedToolsToggle,
	hasActiveSession,
	archived,
	disabled,
	onNewChat,
	onRename,
	onClear,
	onOpenSettings,
	onInspectContext,
	onArchiveToggle,
	onDelete,
	private: isPrivate,
	locked,
	onMakePrivate,
	onMakePublic,
	onUnlock,
	onLock,
}: ChatActionsProps) {
	const privacyItems = !isPrivate
		? [{ key: "private", label: "Make private", icon: <Shield size={15} />, onClick: onMakePrivate, disabled }]
		: locked
			? [{ key: "unlock", label: "Unlock", icon: <LockOpen size={15} />, onClick: onUnlock }]
			: [
					{ key: "lock", label: "Lock", icon: <Lock size={15} />, onClick: onLock, disabled },
					{
						key: "public",
						label: "Remove privacy",
						icon: <LockOpen size={15} />,
						onClick: onMakePublic,
						disabled,
					},
				]
	return (
		<div className="chat-actions">
			<Tooltip label={`Chat brain: ${chatBrain === "subconscious" ? "Subconscious" : "Normal LLM"}`}>
				<IconButton
					aria-label={
						chatBrain === "subconscious"
							? "Switch chat brain to normal LLM"
							: "Switch chat brain to subconscious"
					}
					aria-pressed={chatBrain === "subconscious"}
					variant={chatBrain === "subconscious" ? "filled" : "subtle"}
					disabled={chatBrainDisabled}
					onClick={onChatBrainToggle}
				>
					<BrainCircuit size={18} />
				</IconButton>
			</Tooltip>
			<Box visibleFrom="sm">
				<IconButton
					aria-label="Inspect Clara’s context"
					variant="subtle"
					disabled={!hasActiveSession || locked}
					onClick={onInspectContext}
				>
					<ScanText size={18} />
				</IconButton>
			</Box>
			{reasoningLevels.length > 0 && (
				<Select
					aria-label="Reasoning level"
					title="Reasoning level for the next chat run"
					size="xs"
					w={{ base: 76, sm: 92 }}
					data={reasoningLevels}
					value={reasoningEffort ?? null}
					allowDeselect={false}
					disabled={reasoningDisabled}
					onChange={(value) => {
						if (value) onReasoningChange(value)
					}}
				/>
			)}
			<IconButton
				aria-label={advancedToolsEnabled ? "Disable file writes and shell" : "Enable file writes and shell"}
				aria-pressed={advancedToolsEnabled}
				variant={advancedToolsEnabled ? "filled" : "subtle"}
				disabled={advancedToolsDisabled}
				onClick={onAdvancedToolsToggle}
			>
				<Wrench size={18} />
			</IconButton>
			<IconButton
				aria-label={listening ? "Disable listening on this chat" : "Enable listening on this chat"}
				aria-pressed={listening}
				variant={listening ? "filled" : "subtle"}
				disabled={listeningDisabled}
				onClick={onListeningToggle}
			>
				{listening ? <Mic size={18} /> : <MicOff size={18} />}
			</IconButton>
			<IconButton aria-label="New chat" variant="light" onClick={onNewChat}>
				<MessageSquarePlus size={18} />
			</IconButton>
			<Menu
				trigger={
					<IconButton aria-label="Chat options" variant="light" disabled={!hasActiveSession}>
						<MoreVertical size={18} />
					</IconButton>
				}
				items={[
					{ key: "settings", label: "Chat settings", icon: <Settings2 size={15} />, onClick: onOpenSettings },
					{
						key: "context",
						label: "Inspect context",
						icon: <ScanText size={15} />,
						onClick: onInspectContext,
						disabled: !hasActiveSession || locked,
					},
					...privacyItems,
					{
						key: "rename",
						label: "Rename",
						icon: <Pencil size={15} />,
						onClick: onRename,
						disabled: disabled || locked,
					},
					{
						key: "clear",
						label: "Clear messages",
						icon: <Eraser size={15} />,
						onClick: onClear,
						disabled: disabled || locked,
					},
					{
						key: "archive",
						label: archived ? "Unarchive" : "Archive",
						icon: archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
						onClick: onArchiveToggle,
						disabled,
					},
					{
						key: "delete",
						label: "Delete",
						icon: <Trash2 size={15} />,
						tone: "danger",
						onClick: onDelete,
						disabled,
					},
				]}
			/>
		</div>
	)
}
