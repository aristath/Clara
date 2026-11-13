export { createClaraClient, setExpectedRequestUser } from "./account.js"
export { displayText, normalizeContent } from "./src/browser/types.js"
export { messageContentFromTextAndAttachments, setTextPart } from "./src/browser/chat-content.js"
export { SLASH_COMMANDS, parseSlashCommand } from "./src/browser/slash-commands.js"
export { deviceSettingsFromSettings } from "./src/browser/settings-form.js"
export { emojiQuery, findEmojis } from "./src/features/chat/composer/emoji.js"
export { reasoningSegments } from "./src/browser/index.js"
export { renderMarkdown } from "./src/features/chat/markdown.js"
export {
	messageFromRow,
	mergeStreamContent,
	mergeTranscript,
	hasMessageBody,
	steerSplitRows,
	isMessageStreaming,
} from "./src/features/chat/message-utils.js"
export { groupMessageActivities } from "./src/features/chat/messages/activity-groups.js"
export { toolCallStatus } from "./src/features/chat/messages/tool-status.js"
export { reconnectChatStream, waitForChatReconnect } from "./src/features/chat/stream-reconnect.js"
export { isChatViewportNearBottom, chatScrollViewport } from "./src/features/chat/scroll-follow.js"
export { observeReadReceipts } from "./src/features/chat/read-receipts.js"
export { readPcm } from "./src/features/chat/messages/read-pcm.js"
export { bufferedPcm, SPEECH_RECIPE_MIME } from "./src/browser/speech.js"
export { sfxSource } from "./src/features/chat/messages/sfx-source.js"
export { live } from "./src/live-client.js"
export { chatReasoningOptions, resolveChatReasoningEffort } from "./src/browser/reasoning.js"
export { chatActivityLabel } from "./src/features/chat/activity-label.js"
export { resourceValue, resourceSeverity } from "./src/shell/resource-reading.js"
export { attachmentDetail } from "./src/features/chat/composer/attachment-detail.js"
export { contextMessageView } from "./src/features/chat/context-message.js"
export { chatContextWindow, chatContextReadout } from "./src/features/chat/context-window.js"
export { createVoiceFocus } from "./src/features/chat/voice-focus-controller.js"
export { readVoicePause, subscribeVoicePause } from "./src/features/chat/voice-pause-storage.js"
export { voiceStatusLabel, voicePreview } from "./src/features/chat/voice-status-label.js"
export { observeAudioLevel, audioLevelBands } from "./src/features/chat/audio-level-stream.js"
export { browserPeak, registerPlaybackAudio, registerStreamingAudio } from "./src/features/chat/playback-analysis.js"
export * from "./src/features/calendar/date-input.js"
export * from "./src/features/calendar/calendar-utils.js"
export { recurrenceListValues, frequencies, days, filters } from "./src/features/calendar/recurrence-fields.js"
export { REMINDER_OPTIONS } from "./src/routes/schedule.js"
export * from "./src/features/todos/todo-utils.js"
export { todoTagColors } from "./src/routes/todo-tag-colors.js"
export { clientUuid } from "./src/browser/client-id.js"
export { clara as workbenchClient } from "./src/client.js"
export { parsePlaybookMetadata, playbookMetadataPatch } from "./src/features/playbooks/metadata.js"
export {
	initialPlaybookRunViewState,
	applyPlaybookRunEvent,
	readPlaybookRunStream,
	reasoningOptions,
	resolveReasoningEffort,
	parsePlaybookInputs,
} from "./src/browser/index.js"
export { EXPECTED_USER_HEADER } from "./src/browser/client.js"
export { formatDateTime } from "./src/browser/index.js"
export { runStatusColor, runEventText } from "./src/features/runs/view.js"
export { sortFileEntries, pathCrumbs, joinPath, parentPath } from "./src/features/files/view.js"
export { formatFileDate, formatFileSize, editorLanguageForPath, editorLanguageLabel } from "./src/browser/index.js"
export {
	mediaKind,
	downloadUrl,
	mediaOriginLabel,
	mediaMarkdown,
	mediaIsText,
	generationActive,
	generationStatuses,
} from "./src/features/media/view.js"
export {
	defaultGenerationModel,
	generationParameters,
	updateGenerationParameter,
	generationReferenceError,
	generationPayload,
} from "./src/features/media/generation-form.js"
export { sameBytes } from "./src/features/files/stream-compare.js"
export { findUploadedMedia } from "./src/features/media/upload-recovery.js"
export { memorySettingsDraft } from "./src/features/memory/settings.js"
export { groupSkills, skillDraft, skillInput, skillMatchesInput, newSkillInput } from "./src/features/skills/view.js"
export * from "./src/features/settings/view.js"
export { settingsSections } from "./src/shell/navigation-items.js"
export * from "./src/features/settings/sounds.js"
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
} from "./src/features/automations/view.js"
export { createSettingsAccess } from "./settings-access.js"
export {
	TOOL_PERMISSION_PROFILES,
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
} from "./src/browser/index.js"
export * from "./src/features/settings/journals.js"
export { pairingQrDataUrl, pendingRevocationIds, unrevokedDevices } from "./src/features/connect/view.js"
export { diagnosticMetrics, activityDetail, stringField, mergeActivityEvents } from "./src/features/diagnostics/view.js"
export { formatElapsedDuration, formatTimeOfDay, firstNonEmpty } from "./src/browser/index.js"
export { deleteMediaSelection, mediaDeleteTargets } from "./src/features/media/bulk-delete.js"
export { preserveBrowserRecord, recoverBrowserRecord } from "./src/browser/browser-records.js"
