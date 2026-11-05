export { createClaraClient } from "../../packages/clara-shared/src/client"
export { displayText, normalizeContent } from "../../packages/clara-shared/src/types"
export { messageContentFromTextAndAttachments, setTextPart } from "../../packages/clara-shared/src/chat-content"
export { SLASH_COMMANDS, parseSlashCommand } from "../../packages/clara-shared/src/slash-commands"
export { deviceSettingsFromSettings } from "../../packages/clara-shared/src/settings-form"
export { emojiQuery, findEmojis } from "../clara-web/src/features/chat/composer/emoji"

export { reasoningSegments } from "../../packages/clara-shared/src/index"
export { renderMarkdown } from "../clara-web/src/features/chat/markdown"
export {
	messageFromRow,
	mergeStreamContent,
	mergeTranscript,
	hasMessageBody,
	steerSplitRows,
	isMessageStreaming,
} from "../clara-web/src/features/chat/message-utils"
export { groupMessageActivities } from "../clara-web/src/features/chat/messages/activity-groups"
export { toolCallStatus } from "../clara-web/src/features/chat/messages/tool-status"

export { reconnectChatStream, waitForChatReconnect } from "../clara-web/src/features/chat/stream-reconnect"
export { isChatViewportNearBottom } from "../clara-web/src/features/chat/scroll-follow"
export { observeReadReceipts } from "../clara-web/src/features/chat/read-receipts"
export { readPcm } from "../clara-web/src/features/chat/messages/read-pcm"
export { bufferedPcm, SPEECH_RECIPE_MIME } from "../../packages/clara-shared/src/speech"

export { sfxSource } from "../clara-web/src/features/chat/messages/sfx-source"

export { live } from "../clara-web/src/live-client"
export { chatReasoningOptions, resolveChatReasoningEffort } from "../../packages/clara-shared/src/reasoning"
export { chatActivityLabel } from "../clara-web/src/features/chat/activity-label"
export { resourceValue, resourceSeverity } from "../clara-web/src/shell/resource-reading"

export { attachmentDetail } from "../clara-web/src/features/chat/composer/attachment-detail"

export { contextMessageView } from "../clara-web/src/features/chat/context-message"
export { chatContextWindow } from "../clara-web/src/features/chat/context-window"

export { createVoiceFocus } from "../clara-web/src/features/chat/voice-focus-controller"
export { readVoicePause, subscribeVoicePause } from "../clara-web/src/features/chat/voice-pause-storage"
export { voiceStatusLabel, voicePreview } from "../clara-web/src/features/chat/voice-status-label"
export { observeAudioLevel, audioLevelBands } from "../clara-web/src/features/chat/audio-level-stream"
export {
	browserPeak,
	registerPlaybackAudio,
	registerStreamingAudio,
} from "../clara-web/src/features/chat/playback-analysis"

export * from "../clara-web/src/features/calendar/date-input"
export * from "../clara-web/src/features/calendar/calendar-utils"
export { recurrenceListValues, frequencies, days, filters } from "../clara-web/src/features/calendar/recurrence-fields"
export { REMINDER_OPTIONS } from "../clara-web/src/routes/schedule"

export * from "../clara-web/src/features/todos/todo-utils"
export { todoTagColors } from "../clara-web/src/routes/todo-tag-colors"
export { clientUuid } from "../../packages/clara-shared/src/client-id"

export { clara as workbenchClient, setExpectedRequestUser } from "../clara-web/src/client"
export { parsePlaybookMetadata, playbookMetadataPatch } from "../clara-web/src/features/playbooks/metadata"
export {
	initialPlaybookRunViewState,
	applyPlaybookRunEvent,
	readPlaybookRunStream,
	reasoningOptions,
	resolveReasoningEffort,
	parsePlaybookInputs,
} from "../../packages/clara-shared/src/index"

export { EXPECTED_USER_HEADER } from "../../packages/clara-shared/src/client"

export { formatDateTime } from "../../packages/clara-shared/src/index"
export { runStatusColor, runEventText } from "../clara-web/src/features/runs/view"

export { sortFileEntries, pathCrumbs, joinPath, parentPath } from "../clara-web/src/features/files/view"
export {
	formatFileDate,
	formatFileSize,
	editorLanguageForPath,
	editorLanguageLabel,
} from "../../packages/clara-shared/src/index"

export {
	mediaKind,
	downloadUrl,
	mediaOriginLabel,
	mediaMarkdown,
	mediaIsText,
	generationActive,
	generationStatuses,
} from "../clara-web/src/features/media/view"

export {
	defaultGenerationModel,
	generationParameters,
	updateGenerationParameter,
	generationReferenceError,
	generationPayload,
} from "../clara-web/src/features/media/generation-form"

export { sameBytes } from "../clara-web/src/features/files/stream-compare"

export { findUploadedMedia } from "../clara-web/src/features/media/upload-recovery"

export {
	memoryFilters,
	memoryDraft,
	memoryInput,
	memoryLabels,
	memoryRecallReason,
	memoryMatchesInput,
	memoryInputsEqual,
} from "../clara-web/src/features/memory/view"
export { memorySettingsDraft, memoryStoreFromDraft } from "../clara-web/src/features/memory/settings"
export { formatMemoryTime } from "../../packages/clara-shared/src/index"

export { EXPECTED_MEMORY_COLLECTION_HEADER } from "../../packages/clara-shared/src/client"

export {
	groupSkills,
	skillDraft,
	skillInput,
	skillMatchesInput,
	newSkillInput,
} from "../clara-web/src/features/skills/view"

export * from "../clara-web/src/features/settings/view"
export * from "../clara-web/src/features/settings/sounds"
export {
	AUTHORITIES,
	TRIGGERS,
	newEditor,
	editorFromRule,
	editorStateToInput,
	automationSummary,
	authorityLabel,
	authorityExplanation,
	actionOptionsForAuthority,
	newAction,
	newTrigger,
	runPreview,
	dateValue,
	timeValue,
	parseDate,
	parseTime,
	join,
	split,
	optionalSplit,
} from "../clara-web/src/features/automations/view"
export { createSettingsAccess } from "./settings-access"
export {
	TOOL_PERMISSION_PROFILES,
	normalizeToolPermissions,
	defaultToolPermissionProfile,
	toolPermissionFor,
	SOUL_CORE,
	SOUL_SUBCONSCIOUS_CORE,
	SOUL_MODULE_NAME,
	SOUL_MODES,
	isSubconsciousModule,
	composeSoul,
	parseReasoningLevels,
	MCP_SERVER_TITLE_MAX_LENGTH,
	MCP_SERVER_DESCRIPTION_MAX_LENGTH,
	parseSoundSequence,
	validateSoundSequence,
} from "../../packages/clara-shared/src/index"

export * from "../clara-web/src/features/settings/journals"

export { pairingQrDataUrl, pendingRevocationIds, unrevokedDevices } from "../clara-web/src/features/connect/view"

export {
	diagnosticMetrics,
	activityDetail,
	stringField,
	mergeActivityEvents,
} from "../clara-web/src/features/diagnostics/view"
export { formatElapsedDuration, formatTimeOfDay, firstNonEmpty } from "../../packages/clara-shared/src/index"
