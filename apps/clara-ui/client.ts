export { createClaraClient, setExpectedRequestUser } from "./account"
export { displayText, normalizeContent } from "../../packages/clara-shared/src/types"
export { messageContentFromTextAndAttachments, setTextPart } from "../../packages/clara-shared/src/chat-content"
export { SLASH_COMMANDS, parseSlashCommand } from "../../packages/clara-shared/src/slash-commands"
export { deviceSettingsFromSettings } from "../../packages/clara-shared/src/settings-form"
export { emojiQuery, findEmojis } from "./src/features/chat/composer/emoji"

export { reasoningSegments } from "../../packages/clara-shared/src/index"
export { renderMarkdown } from "./src/features/chat/markdown"
export {
	messageFromRow,
	mergeStreamContent,
	mergeTranscript,
	hasMessageBody,
	steerSplitRows,
	isMessageStreaming,
} from "./src/features/chat/message-utils"
export { groupMessageActivities } from "./src/features/chat/messages/activity-groups"
export { toolCallStatus } from "./src/features/chat/messages/tool-status"

export { reconnectChatStream, waitForChatReconnect } from "./src/features/chat/stream-reconnect"
export { isChatViewportNearBottom, chatScrollViewport } from "./src/features/chat/scroll-follow"
export { observeReadReceipts } from "./src/features/chat/read-receipts"
export { readPcm } from "./src/features/chat/messages/read-pcm"
export { bufferedPcm, SPEECH_RECIPE_MIME } from "../../packages/clara-shared/src/speech"

export { sfxSource } from "./src/features/chat/messages/sfx-source"

export { live } from "./src/live-client"
export { chatReasoningOptions, resolveChatReasoningEffort } from "../../packages/clara-shared/src/reasoning"
export { chatActivityLabel } from "./src/features/chat/activity-label"
export { resourceValue, resourceSeverity } from "./src/shell/resource-reading"

export { attachmentDetail } from "./src/features/chat/composer/attachment-detail"

export { contextMessageView } from "./src/features/chat/context-message"
export { chatContextWindow, chatContextReadout } from "./src/features/chat/context-window"

export { createVoiceFocus } from "./src/features/chat/voice-focus-controller"
export { readVoicePause, subscribeVoicePause } from "./src/features/chat/voice-pause-storage"
export { voiceStatusLabel, voicePreview } from "./src/features/chat/voice-status-label"
export { observeAudioLevel, audioLevelBands } from "./src/features/chat/audio-level-stream"
export { browserPeak, registerPlaybackAudio, registerStreamingAudio } from "./src/features/chat/playback-analysis"

export * from "./src/features/calendar/date-input"
export * from "./src/features/calendar/calendar-utils"
export { recurrenceListValues, frequencies, days, filters } from "./src/features/calendar/recurrence-fields"
export { REMINDER_OPTIONS } from "./src/routes/schedule"

export * from "./src/features/todos/todo-utils"
export { todoTagColors } from "./src/routes/todo-tag-colors"
export { clientUuid } from "../../packages/clara-shared/src/client-id"

export { clara as workbenchClient } from "./src/client"
export { parsePlaybookMetadata, playbookMetadataPatch } from "./src/features/playbooks/metadata"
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
export { runStatusColor, runEventText } from "./src/features/runs/view"

export { sortFileEntries, pathCrumbs, joinPath, parentPath } from "./src/features/files/view"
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
} from "./src/features/media/view"

export {
	defaultGenerationModel,
	generationParameters,
	updateGenerationParameter,
	generationReferenceError,
	generationPayload,
} from "./src/features/media/generation-form"

export { sameBytes } from "./src/features/files/stream-compare"

export { findUploadedMedia } from "./src/features/media/upload-recovery"

export { memorySettingsDraft } from "./src/features/memory/settings"

export { groupSkills, skillDraft, skillInput, skillMatchesInput, newSkillInput } from "./src/features/skills/view"

export * from "./src/features/settings/view"
export { settingsSections } from "./src/shell/navigation-items"
export * from "./src/features/settings/sounds"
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
} from "./src/features/automations/view"
export { createSettingsAccess } from "./settings-access"
export {
	TOOL_PERMISSION_PROFILES,
	normalizeToolPermissions,
	defaultToolPermissionProfile,
	toolPermissionFor,
	toolExposureFor,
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

export * from "./src/features/settings/journals"

export { pairingQrDataUrl, pendingRevocationIds, unrevokedDevices } from "./src/features/connect/view"

export { diagnosticMetrics, activityDetail, stringField, mergeActivityEvents } from "./src/features/diagnostics/view"
export { formatElapsedDuration, formatTimeOfDay, firstNonEmpty } from "../../packages/clara-shared/src/index"

export { deleteMediaSelection, mediaDeleteTargets } from "./src/features/media/bulk-delete"

export { preserveBrowserRecord, recoverBrowserRecord } from "../../packages/clara-shared/src/browser-records"
