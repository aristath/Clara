package clara.app.ui.screens

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.util.Log
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.MicOff
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.FavoriteBorder
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.StopCircle
import androidx.compose.material.icons.outlined.ThumbDownOffAlt
import androidx.compose.material.icons.outlined.ThumbUpOffAlt
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import clara.app.system.chat.ChatController
import clara.app.system.chat.ChatDelivery
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.chat.ChatSession
import clara.app.system.chat.ChatWriteFailure
import clara.app.system.chat.ChatWriteResult
import clara.app.system.chat.imageFromUpload
import clara.app.system.data.ClaraRepository
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PendingUpload
import clara.app.system.files.RemoteFile
import clara.app.system.files.RemoteFileSource
import clara.app.system.service.DataSyncService
import clara.app.system.sync.LOCAL_REACTION_SESSION_ID
import clara.app.ui.components.QuietCard
import clara.app.ui.components.ChatMarkdown
import clara.app.ui.components.ChatHeaderAction
import clara.app.ui.components.ChatHeaderState
import clara.app.ui.files.AndroidChatAttachmentUiActions
import clara.app.ui.files.AndroidChatOcrActions
import clara.app.ui.files.AttachmentCandidate
import clara.app.ui.files.ChatAttachmentUiActions
import clara.app.ui.files.ChatOcrActions
import clara.app.ui.files.DocumentScanSelection
import clara.app.ui.files.PhotoCaptureStore
import clara.app.ui.files.TextContextReview
import clara.app.ui.files.TextContextReviewStore
import clara.app.ui.files.TextReviewStore
import clara.app.ui.files.UPLOAD_DISCARD_FAILURE
import clara.app.ui.files.UploadDiscardPendingException
import clara.app.ui.files.UploadQueueCard
import clara.app.ui.files.resolveUploadCancellation
import clara.app.ui.files.reviewedOcrText
import clara.app.ui.model.string
import clara.app.ui.model.arrayValue
import clara.app.ui.model.int
import clara.app.ui.model.long
import clara.app.ui.model.objectValue
import clara.app.ui.meeting.AndroidMeetingRecorder
import clara.app.ui.meeting.MeetingConsentDialog
import clara.app.ui.meeting.MeetingRecorder
import clara.app.ui.meeting.MeetingRecording
import clara.app.ui.meeting.MeetingRecordingComposerStrip
import clara.app.ui.meeting.MeetingRecordingState
import clara.app.ui.meeting.MeetingRecordingStore
import clara.app.ui.screen.AndroidScreenRecorder
import clara.app.ui.screen.ScreenRecorder
import clara.app.ui.screen.ScreenRecording
import clara.app.ui.screen.ScreenRecordingComposerStrip
import clara.app.ui.screen.ScreenRecordingPreviewDialog
import clara.app.ui.screen.ScreenRecordingState
import clara.app.ui.screen.ScreenProjectionRequestActivity
import clara.app.ui.voice.AndroidVoiceNoteRecorder
import clara.app.ui.voice.VoiceNote
import clara.app.ui.voice.VoiceNoteComposerStrip
import clara.app.ui.voice.VoiceNotePlayer
import clara.app.ui.voice.VoiceNoteRecorder
import clara.app.ui.voice.VoiceNoteState
import clara.app.ui.voice.rememberVoiceNotePlayer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import androidx.core.content.ContextCompat
import com.google.mlkit.common.MlKitException
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import java.util.Locale
import java.util.UUID

private data class AgentChoice(
	val id: String,
	val name: String,
)

private data class ComposerRestore(
	val skillId: String?,
	val temperature: Double,
	val text: String,
	val images: List<ChatPart.Image>,
	val externalContexts: List<ChatPart.ExternalContext>,
)

internal data class ChatSettingsState(
	val models: List<String>,
	val defaultModel: String,
	val contextWindow: Int?,
)

@Composable
fun ChatSurface(
	repository: ClaraRepository,
	controller: ChatController,
	providedAttachmentActions: ChatAttachmentUiActions? = null,
	providedOcrActions: ChatOcrActions? = null,
	providedVoiceNoteRecorder: VoiceNoteRecorder? = null,
	providedVoiceNotePlayer: VoiceNotePlayer? = null,
	providedMeetingRecorder: MeetingRecorder? = null,
	providedScreenRecorder: ScreenRecorder? = null,
	providedTextReviewStore: TextReviewStore? = null,
	requestAttachments: (((List<Uri>) -> Unit) -> Unit)? = null,
	requestPhotoCapture: (((AttachmentCandidate?) -> Unit) -> Unit)? = null,
	requestDocumentScan: (((DocumentScanSelection?) -> Unit) -> Unit)? = null,
	requestQrScan: (((String?) -> Unit) -> Unit)? = null,
	requestOcrImages: (((List<Uri>) -> Unit) -> Unit)? = null,
	requestScreenCapture: (() -> Unit)? = null,
	headerAction: ChatHeaderAction = ChatHeaderAction.NONE,
	onHeaderActionHandled: () -> Unit = {},
	onHeaderStateChanged: (ChatHeaderState) -> Unit = {},
	draftRefreshRequest: String? = null,
	composerFocusRequest: String? = null,
	pendingUploadRevision: Int = 0,
	invocationError: String? = null,
) {
	val context = LocalContext.current
	val focusManager = LocalFocusManager.current
	val keyboard = LocalSoftwareKeyboardController.current
	val dismissInput = {
		focusManager.clearFocus(force = true)
		keyboard?.hide()
	}
	val defaultAttachmentActions = remember(context) { AndroidChatAttachmentUiActions(context) }
	val attachmentActions = providedAttachmentActions ?: defaultAttachmentActions
	val defaultOcrActions = remember(context) { AndroidChatOcrActions(context) }
	val ocrActions = providedOcrActions ?: defaultOcrActions
	val defaultVoiceNoteRecorder = remember(context) { AndroidVoiceNoteRecorder(context) }
	val voiceNoteRecorder = providedVoiceNoteRecorder ?: defaultVoiceNoteRecorder
	val voiceNotePlayer = rememberVoiceNotePlayer(providedVoiceNotePlayer)
	val voiceNoteState by voiceNoteRecorder.state.collectAsState()
	val defaultMeetingRecorder = remember(context) { AndroidMeetingRecorder(context) }
	val meetingRecorder = providedMeetingRecorder ?: defaultMeetingRecorder
	val meetingRecordingState by meetingRecorder.state.collectAsState()
	val defaultScreenRecorder = remember(context) { AndroidScreenRecorder(context) }
	val screenRecorder = providedScreenRecorder ?: defaultScreenRecorder
	val screenRecordingState by screenRecorder.state.collectAsState()
	val readyMeetingId = (meetingRecordingState as? MeetingRecordingState.Ready)?.recording?.id
	var meetingReviewTitleDraft by remember(readyMeetingId) { mutableStateOf<String?>(null) }
	LaunchedEffect(readyMeetingId) {
		meetingReviewTitleDraft = readyMeetingId?.let { repository.loadSensitiveDraft(meetingTitleDraftKey(it)) }
	}
	val photoCaptureStore = remember(context) { PhotoCaptureStore(context) }
	val defaultTextReviewStore = remember(context) { TextContextReviewStore(context) }
	val textReviewStore = providedTextReviewStore ?: defaultTextReviewStore
	val scope = rememberCoroutineScope()
	val messageListState = rememberLazyListState()
	val composerFocus = remember { FocusRequester() }
	val mirrorRevision by repository.revision.collectAsState()
	var liveRevision by remember { mutableIntStateOf(0) }
	var rename by remember { mutableStateOf(false) }
	var renameValue by remember { mutableStateOf("") }
	var chatActionError by remember { mutableStateOf<String?>(null) }
	var clearSession by remember { mutableStateOf(false) }
	var deleteSession by remember { mutableStateOf(false) }
	var privacyDialog by remember { mutableStateOf<ChatHeaderAction?>(null) }
	var privacyPassword by remember { mutableStateOf("") }
	var privacyConfirmation by remember { mutableStateOf("") }
	var privacyError by remember { mutableStateOf<String?>(null) }
	var editingMessage by remember { mutableStateOf<ChatMsg?>(null) }
	var editText by remember { mutableStateOf("") }
	var editActionError by remember { mutableStateOf<String?>(null) }
	var agentDialog by remember { mutableStateOf(false) }
	var skillDialog by remember { mutableStateOf(false) }
	var skillDraftError by remember { mutableStateOf<String?>(null) }
	var chatSettingsDialog by remember { mutableStateOf(false) }
	var agents by remember { mutableStateOf<List<AgentChoice>>(emptyList()) }
	var skills by remember { mutableStateOf<List<SkillRecord>>(emptyList()) }
	var selectedSkillId by remember { mutableStateOf<String?>(null) }
	var chatSettings by remember { mutableStateOf(ChatSettingsState(emptyList(), "", null)) }
	var chatSettingsError by remember { mutableStateOf<String?>(null) }
	var temperature by remember { mutableStateOf(1.0) }
	var draft by remember(controller.activeSessionId) { mutableStateOf("") }
	var draftImages by remember(controller.activeSessionId) { mutableStateOf<List<ChatPart.Image>>(emptyList()) }
	var draftExternalContexts by remember(controller.activeSessionId) { mutableStateOf<List<ChatPart.ExternalContext>>(emptyList()) }
	var composerRevision by remember(controller.activeSessionId) { mutableIntStateOf(0) }
	val composerWriteLane = remember(controller, controller.activeSessionId) { "chat-composer:${controller.activeSessionId ?: "new"}" }
	LaunchedEffect(controller, controller.activeSessionId) {
		val restoreRevision = composerRevision
		val restored = withContext(Dispatchers.IO) {
			ComposerRestore(
				skillId = controller.selectedSkillId(),
				temperature = controller.temperature(),
				text = controller.draft(),
				images = controller.draftImages(),
				externalContexts = controller.draftExternalContexts(),
			)
		}
		if (composerRevision == restoreRevision) {
			selectedSkillId = restored.skillId
			temperature = restored.temperature
			draft = restored.text
			draftImages = restored.images
			draftExternalContexts = restored.externalContexts
		}
	}
	var pendingUploads by remember { mutableStateOf<List<PendingUpload>>(emptyList()) }
	var activeUpload by remember { mutableStateOf<PendingUpload?>(null) }
	var uploadSent by remember { mutableStateOf(0L) }
	var uploadTotal by remember { mutableStateOf(0L) }
	var uploadJob by remember { mutableStateOf<Job?>(null) }
	var uploadError by remember { mutableStateOf<String?>(null) }
	var sendFeedback by remember { mutableStateOf<String?>(null) }
	var sendFailed by remember { mutableStateOf(false) }
	var composerDraftWriteFailed by remember { mutableStateOf(false) }
	var showAttachmentSources by rememberSaveable { mutableStateOf(false) }
	var showMeetingConsent by remember(repository) { mutableStateOf(false) }
	var meetingTitle by remember(repository) { mutableStateOf(MeetingRecordingStore.defaultTitle()) }
	var pendingMicrophoneAction by rememberSaveable { mutableStateOf<String?>(null) }
	var showQrScanner by rememberSaveable { mutableStateOf(false) }
	var pendingCameraAction by rememberSaveable { mutableStateOf<String?>(null) }
	var pendingPhotoPath by rememberSaveable { mutableStateOf<String?>(null) }
	var captureError by rememberSaveable { mutableStateOf<String?>(null) }
	var captureErrorOffersSettings by rememberSaveable { mutableStateOf(false) }
	var textReviewId by rememberSaveable { mutableStateOf<String?>(null) }
	var textReviewCleanupId by rememberSaveable { mutableStateOf<String?>(null) }
	LaunchedEffect(repository) {
		repository.loadSensitiveDraft(MEETING_CONSENT_TITLE_DRAFT_KEY)?.let {
			meetingTitle = it
			showMeetingConsent = true
		}
		textReviewId = repository.loadDraft(TEXT_REVIEW_ACTIVE_DRAFT_KEY)
		textReviewCleanupId = repository.loadDraft(TEXT_REVIEW_CLEANUP_DRAFT_KEY)
	}
	var textReviewRecoveryPending by rememberSaveable { mutableStateOf(false) }
	var textReviewRecoveryAttempt by rememberSaveable { mutableIntStateOf(0) }
	var textReview by remember { mutableStateOf<TextContextReview?>(null) }
	var reviewText by remember { mutableStateOf("") }
	var ocrProgress by rememberSaveable { mutableStateOf<String?>(null) }
	var ocrJob by remember { mutableStateOf<Job?>(null) }
	var previewRecording by remember { mutableStateOf<ScreenRecording?>(null) }
	var reactions by remember { mutableStateOf<Map<Int, String>>(emptyMap()) }
	var followedSession by remember { mutableStateOf<String?>(null) }
	var followLatest by remember { mutableStateOf(true) }
	var pinningLatest by remember { mutableStateOf(false) }
	val connection by repository.connection.collectAsState()

	suspend fun saveMeetingDraft(
		key: String,
		value: String?,
		action: String,
	): Boolean =
		repository.saveSensitiveDraft(key, value).fold(
			onSuccess = { true },
			onFailure = {
				captureError = "Couldn’t $action because Clara couldn’t save it securely on this phone. Free storage and try again."
				captureErrorOffersSettings = false
				false
			},
		)

	LaunchedEffect(voiceNoteRecorder) { voiceNoteRecorder.restore() }
	LaunchedEffect(meetingRecorder) { meetingRecorder.restore() }
	LaunchedEffect(screenRecorder) { screenRecorder.restore() }
	LaunchedEffect(meetingRecordingState) {
		if (meetingRecordingState !is MeetingRecordingState.Idle && showMeetingConsent) {
			saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, null, "finish restoring the meeting recording")
			showMeetingConsent = false
		}
	}

	suspend fun saveComposerDraft(
		text: String,
		images: List<ChatPart.Image>,
		skillId: String?,
		externalContexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): ChatWriteResult =
		withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) {
			controller.updateComposerDraftResult(text, images, skillId, externalContexts, relatedDraftUpdates)
		}

	fun reportComposerDraftFailure(result: ChatWriteResult) {
		sendFeedback = chatWriteFailureMessage(result.failure, "draft")
		sendFailed = true
		composerDraftWriteFailed = true
	}

	suspend fun setImages(images: List<ChatPart.Image>): Boolean {
		val saved = saveComposerDraft(draft, images, selectedSkillId, draftExternalContexts)
		if (!saved.queued) {
			reportComposerDraftFailure(saved)
			return false
		}
		draftImages = images
		return true
	}

	suspend fun setExternalContexts(
		contexts: List<ChatPart.ExternalContext>,
		relatedDraftUpdates: Map<String, String?> = emptyMap(),
	): Boolean {
		val saved = saveComposerDraft(draft, draftImages, selectedSkillId, contexts, relatedDraftUpdates)
		if (!saved.queued) {
			reportComposerDraftFailure(saved)
			return false
		}
		draftExternalContexts = contexts
		return true
	}

	suspend fun finishTextReviewCleanup(id: String): Boolean {
		val removed = runCatching { textReviewStore.discard(id) }.getOrDefault(false)
		if (!removed) return false
		if (repository.replaceDrafts(mapOf(TEXT_REVIEW_CLEANUP_DRAFT_KEY to null)).isFailure) return false
		if (textReviewCleanupId == id) textReviewCleanupId = null
		return true
	}

	fun reportTextReviewCleanupFailure() {
		textReviewRecoveryPending = true
		uploadError =
			"A private text review still needs local cleanup. Its content was not sent; free storage if needed, then retry."
	}

	fun startUpload(pending: PendingUpload) {
		if (pending.discardPending || pending.cancelPending) {
			uploadError = if (pending.discardPending) UPLOAD_DISCARD_FAILURE else "This upload is waiting for Clara to confirm cancellation."
			return
		}
		uploadJob?.cancel()
		activeUpload = pending
		uploadSent = 0
		uploadTotal = pending.file.length()
		uploadError = null
		uploadJob =
			scope.launch {
				var completed = false
				val result =
					withContext(Dispatchers.IO) {
						repository.upload(pending) { sent, total ->
							scope.launch {
								if (activeUpload?.uploadId == pending.uploadId) {
									uploadSent = sent
									uploadTotal = total
								}
							}
						}
					}
				if (result.isSuccess) {
					val uploaded = result.getOrNull()?.result
					val image = uploaded?.let(::imageFromUpload)
					val externalContext = uploaded?.let { externalContextFromUpload(pending, it) }
					if (image != null || externalContext != null) {
						val nextImages = image?.let { (draftImages + it).distinctBy(ChatPart.Image::assetId) } ?: draftImages
						val nextContexts =
							externalContext?.let {
								(draftExternalContexts + it).distinctBy { context -> context.source to context.uri }
							} ?: draftExternalContexts
						val savedDraft = saveComposerDraft(draft, nextImages, selectedSkillId, nextContexts)
						if (savedDraft.queued) {
							draftImages = nextImages
							draftExternalContexts = nextContexts
							val cleanup = runCatching { withContext(Dispatchers.IO) { attachmentActions.discardUpload(pending.uploadId) } }
							pendingUploads =
								if (cleanup.isSuccess) pendingUploads.filterNot { it.uploadId == pending.uploadId }
								else pendingUploads.map {
									if (it.uploadId == pending.uploadId && cleanup.exceptionOrNull() is UploadDiscardPendingException) {
										it.copy(discardPending = true)
									} else {
										it
									}
								}
							if (cleanup.isFailure) uploadError = cleanup.exceptionOrNull()?.message ?: UPLOAD_DISCARD_FAILURE
							completed = true
						} else {
							uploadError = chatWriteFailureMessage(savedDraft.failure, "attachment")
						}
					} else {
						uploadError = "Clara returned invalid attachment metadata"
					}
				} else {
					uploadError = uploadFailureMessage(pending, result.exceptionOrNull())
				}
				activeUpload = null
				uploadJob = null
				if (completed) {
					pendingUploads.firstOrNull { !it.discardPending && !it.cancelPending && (it.completedResult != null || connection.connected) }?.let(::startUpload)
				}
			}
	}

	fun discardUpload(pending: PendingUpload) {
		scope.launch {
			val wasActive = activeUpload?.uploadId == pending.uploadId
			if (wasActive) uploadJob?.cancelAndJoin()
			if (pendingUploads.none { it.uploadId == pending.uploadId } && activeUpload?.uploadId != pending.uploadId) return@launch
			activeUpload = null
			uploadJob = null
			if ((wasActive || pending.cancelPending) && !pending.discardPending) {
				val cancellation = withContext(Dispatchers.IO) { repository.cancelUpload(pending.uploadId) }
				if (cancellation.isFailure) {
					uploadError = "Couldn’t save the upload cancellation on this phone. Free storage and try again."
					return@launch
				}
				val resolution = resolveUploadCancellation(pending, cancellation.getOrThrow())
				pendingUploads =
					if (resolution.pending == null) pendingUploads.filterNot { it.uploadId == pending.uploadId }
					else pendingUploads.map { if (it.uploadId == pending.uploadId) resolution.pending else it }
				uploadError = resolution.error
				resolution.completed?.let(::startUpload)
				return@launch
			}
			val deletion = runCatching { withContext(Dispatchers.IO) { attachmentActions.discardUpload(pending.uploadId) } }
			pendingUploads =
				if (deletion.isSuccess) pendingUploads.filterNot { it.uploadId == pending.uploadId }
				else pendingUploads.map {
					if (it.uploadId == pending.uploadId && deletion.exceptionOrNull() is UploadDiscardPendingException) it.copy(discardPending = true) else it
				}
			uploadError = deletion.exceptionOrNull()?.message
		}
	}

	suspend fun prepareCandidates(candidates: List<AttachmentCandidate>): Pair<List<PendingUpload>, Int> {
		val staged = mutableListOf<PendingUpload>()
		var failures = 0
		candidates.forEach { candidate ->
			runCatching { attachmentActions.stageAttachment(candidate.uri, candidate.mimeType, controller.activeSessionId) }
				.onSuccess(staged::add)
				.onFailure { failures += 1 }
		}
		return staged to failures
	}

	fun enqueueStaged(staged: List<PendingUpload>) {
		if (staged.isEmpty()) return
		pendingUploads = (pendingUploads + staged).distinctBy { it.uploadId }
		if (activeUpload == null) startUpload(staged.first())
	}

	fun stageSelectedAttachments(uris: List<Uri>) {
		if (uris.isEmpty()) return
		scope.launch {
			val selection = attachmentSelection(uris)
			val (staged, failures) = prepareCandidates(selection.uris.map(::AttachmentCandidate))
			uploadError = attachmentSelectionMessage(selection.omittedCount, failures)
			enqueueStaged(staged)
		}
	}

	fun stageVoiceNote(note: VoiceNote) {
		scope.launch {
			val staged =
				runCatching {
					withContext(Dispatchers.IO) {
						attachmentActions.stageVoiceNote(voiceNoteRecorder.contentUri(note), controller.activeSessionId)
					}
				}.getOrElse { error ->
					uploadError = "Couldn’t prepare the voice note: ${error.message ?: "storage unavailable"}"
					return@launch
				}
			enqueueStaged(listOf(staged))
			voiceNoteRecorder.discard()
		}
	}

	fun stageMeetingRecording(recording: MeetingRecording, reviewedTitle: String) {
		scope.launch {
			val staged =
				runCatching {
					withContext(Dispatchers.IO) {
						val reviewed = meetingRecorder.rename(recording, reviewedTitle)
						attachmentActions.stageMeetingRecording(
							meetingRecorder.contentUri(reviewed),
							reviewed.filename,
							controller.activeSessionId,
						)
					}
				}.getOrElse { error ->
					uploadError = "Couldn’t prepare the meeting recording: ${error.message ?: "storage unavailable"}"
					return@launch
				}
			if (!saveMeetingDraft(meetingTitleDraftKey(recording.id), null, "finish adding the meeting recording")) {
				val deletion = runCatching { withContext(Dispatchers.IO) { attachmentActions.discardUpload(staged.uploadId) } }
				if (deletion.isFailure) {
					pendingUploads =
						(pendingUploads + staged.copy(discardPending = deletion.exceptionOrNull() is UploadDiscardPendingException))
							.distinctBy { it.uploadId }
					uploadError = deletion.exceptionOrNull()?.message ?: UPLOAD_DISCARD_FAILURE
				}
				return@launch
			}
			enqueueStaged(listOf(staged))
			meetingRecorder.discard()
		}
	}

	fun stageScreenRecording(recording: ScreenRecording) {
		scope.launch {
			val staged =
				runCatching {
					withContext(Dispatchers.IO) {
						attachmentActions.stageScreenRecording(screenRecorder.contentUri(recording), controller.activeSessionId)
					}
				}.getOrElse { error ->
					uploadError = "Couldn’t prepare the screen recording: ${error.message ?: "storage unavailable"}"
					return@launch
				}
			enqueueStaged(listOf(staged))
			screenRecorder.discard()
		}
	}

	suspend fun showTextReview(review: TextContextReview) {
		if (textReviewCleanupId != null) {
			reportTextReviewCleanupFailure()
			return
		}
		val previousId = textReviewId
		val id =
			runCatching { textReviewStore.save(review) }.getOrElse { error ->
				uploadError = "Couldn’t save the pending text review: ${error.message ?: "storage unavailable"}."
				return
			}
		val updates =
			buildMap<String, String?> {
				put(TEXT_REVIEW_ACTIVE_DRAFT_KEY, id)
				put(textReviewDraftKey(id), review.text)
				previousId?.let {
					put(textReviewDraftKey(it), null)
					put(TEXT_REVIEW_CLEANUP_DRAFT_KEY, it)
				}
			}
		if (repository.replaceDrafts(updates).isFailure) {
			if (!textReviewStore.discard(id)) {
				textReviewCleanupId = id
				reportTextReviewCleanupFailure()
				return
			}
			uploadError = "Couldn’t save the pending text review locally. Free storage and try again."
			return
		}
		textReviewId = id
		textReview = review
		reviewText = review.text
		if (previousId != null) {
			textReviewCleanupId = previousId
		}
	}

	fun beginOcr(
		pages: List<Uri>,
		label: String,
	) {
		if (pages.isEmpty()) return
		ocrJob?.cancel()
		ocrJob =
			scope.launch {
				ocrProgress = "Reading page 1 of ${pages.size}…"
				try {
					val recognized =
						ocrActions.recognize(pages) { completed, total ->
							withContext(Dispatchers.Main.immediate) {
								ocrProgress =
									if (completed >= total) "Finishing text review…"
									else "Reading page ${completed + 1} of $total…"
							}
						}
					val text = reviewedOcrText(recognized)
					if (text.isBlank()) {
						uploadError = "No readable English or Greek text was found. The images remain attached."
					} else {
						showTextReview(
							TextContextReview(
								title = "Review scanned text",
								label = label,
								source = "android_ocr",
								text = text,
								capturedAt = System.currentTimeMillis(),
							),
						)
					}
				} catch (_: CancellationException) {
					uploadError = "Text reading stopped. The images remain attached."
				} catch (error: Throwable) {
					uploadError = "Couldn’t read the scanned text: ${error.message ?: "unknown error"}. The images remain attached."
				} finally {
					ocrProgress = null
					ocrJob = null
				}
			}
	}

	fun acceptQr(raw: String?) {
		val text = raw?.trim().orEmpty()
		if (text.isEmpty()) return
		showQrScanner = false
		scope.launch {
			showTextReview(
				TextContextReview(
					title = "Review QR code",
					label = "QR code",
					source = "android_qr",
					text = text,
					capturedAt = System.currentTimeMillis(),
				),
			)
		}
	}

	val attachmentPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments(), ::stageSelectedAttachments)
	val ocrImagePicker =
		rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
			if (uris.isEmpty()) return@rememberLauncherForActivityResult
			scope.launch {
				val selection = attachmentSelection(uris)
				val (staged, failures) = prepareCandidates(selection.uris.map { AttachmentCandidate(it, "image/*") })
				uploadError = attachmentSelectionMessage(selection.omittedCount, failures)
				enqueueStaged(staged)
				beginOcr(selection.uris, if (selection.uris.size == 1) "Image text" else "${selection.uris.size} image pages")
			}
		}

	fun stageCapturedPhoto(candidate: AttachmentCandidate?) {
		if (candidate == null) return
		scope.launch {
			val (staged, failures) = prepareCandidates(listOf(candidate))
			enqueueStaged(staged)
			if (failures > 0) uploadError = "Couldn’t prepare the captured photo."
		}
	}

	val takePictureLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { saved ->
			val capture = photoCaptureStore.restore(pendingPhotoPath)
			if (saved && capture != null && java.io.File(capture.path).length() > 0L) {
				scope.launch {
					try {
						val (staged, failures) = prepareCandidates(listOf(AttachmentCandidate(capture.uri, "image/jpeg")))
						enqueueStaged(staged)
						if (failures > 0) uploadError = "Couldn’t prepare the captured photo."
					} finally {
						photoCaptureStore.discard(capture.path)
						pendingPhotoPath = null
					}
				}
			} else {
				photoCaptureStore.discard(pendingPhotoPath)
				pendingPhotoPath = null
				if (saved) {
					captureError = "The camera did not return a usable photo."
					captureErrorOffersSettings = false
				}
			}
		}

	fun launchPreparedPhoto() {
		val capture = photoCaptureStore.restore(pendingPhotoPath)
		if (capture == null) {
			pendingPhotoPath = null
			captureError = "The prepared camera file is no longer available."
			captureErrorOffersSettings = false
			return
		}
		runCatching { takePictureLauncher.launch(capture.uri) }
			.onFailure { error ->
				photoCaptureStore.discard(capture.path)
				pendingPhotoPath = null
				captureError = "No camera could take the photo: ${error.message ?: "camera unavailable"}"
				captureErrorOffersSettings = false
			}
	}

	val cameraPermissionLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
			val action = pendingCameraAction
			pendingCameraAction = null
			if (granted) {
				when (action) {
					"photo" -> launchPreparedPhoto()
					"qr" -> showQrScanner = true
				}
			} else {
				if (action == "photo") {
					photoCaptureStore.discard(pendingPhotoPath)
					pendingPhotoPath = null
				}
				captureError = "Camera access is required for this action. You can allow it in Clara’s app settings."
				captureErrorOffersSettings = true
			}
		}
	val microphonePermissionLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
			val action = pendingMicrophoneAction
			pendingMicrophoneAction = null
			if (granted) {
				when (action) {
					"voice_note" -> voiceNoteRecorder.start()
					"meeting" -> {
						if (meetingRecorder.start(meetingTitle)) {
							showMeetingConsent = false
							scope.launch { saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, null, "finish starting the meeting recording") }
						} else {
							showMeetingConsent = true
							captureError = "Couldn’t start the meeting recording. Try again."
							captureErrorOffersSettings = false
						}
					}
				}
			} else {
				if (action == "meeting") {
					scope.launch {
						val dismissed = saveMeetingDraft(
							MEETING_CONSENT_TITLE_DRAFT_KEY,
							null,
							"dismiss the meeting recording request",
						)
						showMeetingConsent = !dismissed
						if (dismissed) {
							captureError = "Microphone access is required to record audio. You can allow it in Clara’s app settings."
							captureErrorOffersSettings = true
						}
					}
				} else {
					captureError = "Microphone access is required to record audio. You can allow it in Clara’s app settings."
					captureErrorOffersSettings = true
				}
			}
		}

	fun requestVoiceNote() {
		showAttachmentSources = false
		if (meetingRecordingState !is MeetingRecordingState.Idle) {
			captureError = "Finish, add, recover, or discard the current meeting recording before recording a voice note."
			captureErrorOffersSettings = false
			return
		}
		if (screenRecordingState is ScreenRecordingState.Recording || screenRecordingState is ScreenRecordingState.Ready) {
			captureError = "Finish, add, or discard the current screen recording before recording a voice note."
			captureErrorOffersSettings = false
			return
		}
		if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
			voiceNoteRecorder.start()
		} else {
			pendingMicrophoneAction = "voice_note"
			microphonePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
		}
	}

	fun requestMeetingRecording() {
		showAttachmentSources = false
		if (voiceNoteState !is VoiceNoteState.Idle) {
			captureError = "Finish, add, or discard the current voice note before recording a meeting."
			captureErrorOffersSettings = false
			return
		}
		if (screenRecordingState !is ScreenRecordingState.Idle) {
			captureError = "Finish, add, or discard the current screen recording before recording a meeting."
			captureErrorOffersSettings = false
			return
		}
		if (meetingRecordingState !is MeetingRecordingState.Idle) {
			captureError = "A meeting recording is already active or waiting for review."
			captureErrorOffersSettings = false
			return
		}
		val defaultTitle = MeetingRecordingStore.defaultTitle()
		scope.launch {
			if (!saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, defaultTitle, "open the meeting recording request")) return@launch
			meetingTitle = defaultTitle
			showMeetingConsent = true
		}
	}

	fun startMeetingRecording() {
		if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
			if (meetingRecorder.start(meetingTitle)) {
				showMeetingConsent = false
				scope.launch { saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, null, "finish starting the meeting recording") }
			} else {
				captureError = "Couldn’t start the meeting recording. Try again."
				captureErrorOffersSettings = false
			}
		} else {
			showMeetingConsent = false
			pendingMicrophoneAction = "meeting"
			microphonePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
		}
	}

	fun requestScreenRecording() {
		showAttachmentSources = false
		if (meetingRecordingState !is MeetingRecordingState.Idle) {
			captureError = "Finish, add, recover, or discard the current meeting recording before recording the screen."
			captureErrorOffersSettings = false
			return
		}
		if (voiceNoteState is VoiceNoteState.Recording || voiceNoteState is VoiceNoteState.Ready) {
			captureError = "Finish, add, or discard the current voice note before recording the screen."
			captureErrorOffersSettings = false
			return
		}
		if (screenRecordingState is ScreenRecordingState.Ready) {
			captureError = "Add or discard the screen recording that is already waiting for review."
			captureErrorOffersSettings = false
			return
		}
		if (screenRecordingState is ScreenRecordingState.Recording) return
		runCatching {
			if (requestScreenCapture != null) requestScreenCapture()
			else context.startActivity(Intent(context, ScreenProjectionRequestActivity::class.java))
		}
			.onFailure { error ->
				captureError = "Android could not open screen sharing: ${error.message ?: "screen recording unavailable"}"
				captureErrorOffersSettings = false
			}
	}

	fun withCameraPermission(action: String) {
		if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
			when (action) {
				"photo" -> launchPreparedPhoto()
				"qr" -> showQrScanner = true
			}
		} else {
			pendingCameraAction = action
			cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
		}
	}

	fun requestPhoto() {
		showAttachmentSources = false
		if (requestPhotoCapture != null) {
			requestPhotoCapture(::stageCapturedPhoto)
			return
		}
		runCatching { photoCaptureStore.create() }
			.onSuccess { capture ->
				pendingPhotoPath = capture.path
				withCameraPermission("photo")
			}
			.onFailure { error ->
				captureError = error.message ?: "Could not prepare the camera"
				captureErrorOffersSettings = false
			}
	}

	fun requestQr() {
		showAttachmentSources = false
		if (requestQrScan != null) {
			requestQrScan(::acceptQr)
			return
		}
		withCameraPermission("qr")
	}

	fun processDocumentScan(selection: DocumentScanSelection?) {
		if (selection == null) return
		val pages = selection.pages.distinct()
		val candidates =
			pages.map { AttachmentCandidate(it, "image/jpeg") } +
				listOfNotNull(selection.pdf?.let { AttachmentCandidate(it, "application/pdf") })
		if (candidates.isEmpty()) {
			captureError = "The scanner did not return any pages."
			captureErrorOffersSettings = false
			return
		}
		scope.launch {
			val (staged, failures) = prepareCandidates(candidates)
			enqueueStaged(staged)
			if (failures > 0) {
				uploadError = "Couldn’t prepare $failures scanned file${if (failures == 1) "" else "s"}. The other pages remain attached."
			}
			if (pages.isNotEmpty()) beginOcr(pages, if (pages.size == 1) "Scanned page" else "${pages.size} scanned pages")
		}
	}

	val documentScannerOptions =
		remember {
			GmsDocumentScannerOptions.Builder()
				.setGalleryImportAllowed(true)
				.setPageLimit(MAX_SCANNED_DOCUMENT_PAGES)
				.setResultFormats(
					GmsDocumentScannerOptions.RESULT_FORMAT_JPEG,
					GmsDocumentScannerOptions.RESULT_FORMAT_PDF,
				)
				.setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
				.build()
		}
	val documentScanner = remember(documentScannerOptions) { GmsDocumentScanning.getClient(documentScannerOptions) }
	val documentScannerLauncher =
		rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
			if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
			val scan = GmsDocumentScanningResult.fromActivityResultIntent(result.data)
			processDocumentScan(
				scan?.let {
					DocumentScanSelection(
						pages = it.pages?.map { page -> page.imageUri }.orEmpty(),
						pdf = it.pdf?.uri,
					)
				},
			)
		}

	fun requestDocument() {
		showAttachmentSources = false
		if (requestDocumentScan != null) {
			requestDocumentScan(::processDocumentScan)
			return
		}
		val activity = context.findActivity()
		if (activity == null) {
			captureError = "The document scanner is unavailable in this window."
			captureErrorOffersSettings = false
			return
		}
		ocrProgress = "Opening document scanner…"
		documentScanner.getStartScanIntent(activity)
			.addOnSuccessListener { sender ->
				ocrProgress = null
				runCatching { documentScannerLauncher.launch(IntentSenderRequest.Builder(sender).build()) }
					.onFailure { error ->
						captureError = documentScannerError(error)
						captureErrorOffersSettings = false
					}
			}
			.addOnFailureListener { error ->
				ocrProgress = null
				captureError = documentScannerError(error)
				captureErrorOffersSettings = false
			}
	}

	DisposableEffect(controller) {
		val detachEvents = controller.attach()
		val detachChange = controller.onChange { liveRevision += 1 }
		onDispose {
			detachEvents()
			detachChange()
		}
	}
	LaunchedEffect(textReviewId, textReviewCleanupId, textReviewRecoveryAttempt) {
		textReviewCleanupId?.let { cleanupId ->
			if (!finishTextReviewCleanup(cleanupId)) {
				reportTextReviewCleanupFailure()
				return@LaunchedEffect
			}
			textReviewRecoveryPending = false
		}
		val id = textReviewId ?: return@LaunchedEffect
		val restored = textReviewStore.load(id)
		if (restored == null) {
			val retained =
				repository.replaceDrafts(
					mapOf(
						TEXT_REVIEW_ACTIVE_DRAFT_KEY to null,
						textReviewDraftKey(id) to null,
						TEXT_REVIEW_CLEANUP_DRAFT_KEY to id,
					),
				).isSuccess
			if (!retained) {
				reportTextReviewCleanupFailure()
				return@LaunchedEffect
			}
			textReviewId = null
			textReviewCleanupId = id
			textReview = null
			reviewText = ""
			if (finishTextReviewCleanup(id)) {
				textReviewRecoveryPending = false
				uploadError = "A pending text review could not be restored and was removed. Any attached files remain available."
			} else {
				reportTextReviewCleanupFailure()
			}
		} else {
			textReviewRecoveryPending = false
			textReview = restored
			reviewText = repository.loadDraft(textReviewDraftKey(id)) ?: restored.text
		}
	}
	LaunchedEffect(Unit) {
		repository.read("agents.list").getOrNull()?.let { value ->
			agents =
				(value as? JsonArray)
					?.mapNotNull { element ->
						val row = element as? JsonObject ?: return@mapNotNull null
						AgentChoice(row.string("id") ?: return@mapNotNull null, row.string("name") ?: "Agent")
					}
					.orEmpty()
		}
		skills = parseSkills(repository.read("skills.list").getOrNull()).filterNot(SkillRecord::disabled)
		val settings = repository.read("settings.get").getOrNull() as? JsonObject
		val health = repository.read("health.get").getOrNull() as? JsonObject
		chatSettings = parseChatSettings(settings, health)
	}
	LaunchedEffect(attachmentActions, pendingUploadRevision, connection.connected, controller.activeSessionId, mirrorRevision) {
		val restored = runCatching { attachmentActions.pendingUploads(controller.activeSessionId) }.getOrDefault(emptyList())
		pendingUploads = restored
		if (activeUpload == null) {
			restored.firstOrNull { !it.discardPending && !it.cancelPending && (it.completedResult != null || connection.connected) }?.let(::startUpload)
		}
	}
	LaunchedEffect(draftRefreshRequest) {
		if (draftRefreshRequest != null) {
			val restored = withContext(Dispatchers.IO) {
				Triple(controller.draft(), controller.draftImages(), controller.draftExternalContexts())
			}
			draft = restored.first
			draftImages = restored.second
			draftExternalContexts = restored.third
		}
	}
	LaunchedEffect(composerFocusRequest) {
		if (composerFocusRequest != null) {
			composerFocus.requestFocus()
			keyboard?.show()
		}
	}

	val active = controller.activeSessionId
	var sessions by remember(controller) { mutableStateOf<List<ChatSession>>(emptyList()) }
	var messages by remember(controller) { mutableStateOf<List<ChatMsg>>(emptyList()) }
	var loadedSessionId by remember(controller) { mutableStateOf<String?>(null) }
	var historyLoaded by remember(controller) { mutableStateOf(false) }
	val historyLoading = !historyLoaded || loadedSessionId != active
	LaunchedEffect(controller, active) {
		snapshotFlow { mirrorRevision to liveRevision }.collect {
			val snapshot = withContext(Dispatchers.IO) {
				val sessionRows = controller.sessions()
				val locked = sessionRows.firstOrNull { row -> row.id == active }?.locked == true
				sessionRows to if (locked) emptyList() else controller.messages()
			}
			sessions = snapshot.first
			messages = snapshot.second
			loadedSessionId = active
			historyLoaded = true
		}
	}
	LaunchedEffect(active) {
		selectedSkillId = withContext(Dispatchers.IO) { controller.selectedSkillId() }
		reactions = emptyMap()
		if (active != null) {
			val result = repository.read("sessions.reactions", buildJsonObject { put("sessionId", active) })
			reactions = parseSessionReactions(result.getOrNull())
		}
	}
	LaunchedEffect(active, messages.map(ChatMsg::id)) {
		if (historyLoading) return@LaunchedEffect
		val sessionId = active ?: return@LaunchedEffect
		val messageId = repository.loadDraft(chatEditActiveKey(sessionId)) ?: return@LaunchedEffect
		val restored = messages.firstOrNull { it.id == messageId } ?: return@LaunchedEffect
		editingMessage = restored
		editText = repository.loadDraft(chatEditDraftKey(sessionId, messageId)) ?: restored.content
		editActionError = null
	}
	LaunchedEffect(active) {
		val sessionId = active ?: return@LaunchedEffect
		val restoredRename = repository.loadDraft(chatRenameDraftKey(sessionId)) ?: return@LaunchedEffect
		renameValue = restoredRename
		chatActionError = null
		rename = true
	}
	val activeSession = sessions.firstOrNull { it.id == active }
	val activeLocked = activeSession?.locked == true
	val voiceClientId = remember { UUID.randomUUID().toString() }
	val voiceSequence = remember { java.util.concurrent.atomic.AtomicLong() }
	var pausedVoiceChats by remember { mutableStateOf(emptySet<String>()) }
	val voicePaused = active?.let(pausedVoiceChats::contains) == true
	var voiceSnapshot by remember(active, voiceClientId) { mutableStateOf<VoiceComposerStatus?>(null) }
	val voiceLifecycle = LocalLifecycleOwner.current
	var voiceForeground by remember { mutableStateOf(voiceLifecycle.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
	val voiceListeningEnabled =
		voiceForeground && connection.connected && !activeLocked && activeSession?.archived != true &&
			activeSession?.listeningMode in listOf("wake", "always-on")
	val voiceStatus = voiceSnapshot.takeIf { voiceListeningEnabled }
	LaunchedEffect(repository, active, voiceClientId, voiceListeningEnabled) {
		voiceSnapshot = null
		val sessionId = active?.takeIf { voiceListeningEnabled } ?: return@LaunchedEffect
		try {
			while (true) {
				val response = repository.read(
					"audio.voiceStatus",
					buildJsonObject { put("sessionId", sessionId); put("clientId", voiceClientId) },
				)
				voiceSnapshot = parseVoiceComposerStatus(response.getOrNull(), sessionId, voiceClientId)
				kotlinx.coroutines.delay(250)
			}
		} finally {
			voiceSnapshot = null
		}
	}
	DisposableEffect(voiceLifecycle) {
		val observer = LifecycleEventObserver { _, _ -> voiceForeground = voiceLifecycle.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) }
		voiceLifecycle.lifecycle.addObserver(observer)
		onDispose { voiceLifecycle.lifecycle.removeObserver(observer) }
	}
	DisposableEffect(repository, voiceClientId) {
		onDispose { clara.app.ui.DurableUiWrites.launch {
			repository.read("audio.voiceFocus", buildJsonObject { put("clientId", voiceClientId); put("sequence", voiceSequence.incrementAndGet()); put("sessionId", JsonNull) })
		} }
	}
	LaunchedEffect(repository, voiceClientId, activeSession?.id, activeLocked, activeSession?.archived, voiceForeground, voicePaused) {
		val destination = activeSession?.id?.takeIf { voiceForeground && !activeLocked && activeSession?.archived != true }
		var claim = true
		do {
			repository.read("audio.voiceFocus", buildJsonObject { put("clientId", voiceClientId); put("sequence", voiceSequence.incrementAndGet()); put("sessionId", destination?.let(::JsonPrimitive) ?: JsonNull); put("claim", claim); put("paused", voicePaused) })
			claim = false
			if (destination == null) break
			kotlinx.coroutines.delay(5000)
		} while (true)
	}

	LaunchedEffect(activeSession?.id, activeLocked) {
		if (activeLocked) {
			privacyPassword = ""
			privacyConfirmation = ""
			privacyError = null
			privacyDialog = ChatHeaderAction.UNLOCK
		}
	}
	val selectedSkill = skills.firstOrNull { it.id == selectedSkillId }
	val lastUserMessageId = messages.lastOrNull { it.role == "user" }?.id
	val lastMessageRevision = messages.lastOrNull()?.let { "${it.id}:${it.rawContent.length}:${it.parts.size}:${it.live}" }
	LaunchedEffect(messageListState) {
		snapshotFlow {
			Triple(
				messageListState.isScrollInProgress,
				messageListState.firstVisibleItemIndex,
				messageListState.firstVisibleItemScrollOffset,
			)
		}.collect { (scrolling, firstVisibleItemIndex, firstVisibleItemScrollOffset) ->
			if (scrolling && !pinningLatest) {
				followLatest = firstVisibleItemIndex == 0 && firstVisibleItemScrollOffset == 0
			}
		}
	}
	LaunchedEffect(active, historyLoading, messages.size, lastMessageRevision) {
		if (historyLoading) return@LaunchedEffect
		val sessionChanged = followedSession != active
		if (sessionChanged) {
			followedSession = active
			followLatest = true
		}
		if (followLatest && messages.isNotEmpty()) {
			pinningLatest = true
			try {
				// The newest message is item zero in the bottom-anchored list, so opening
				// and streaming both need one deterministic scroll operation.
				messageListState.scrollToItem(0)
			} finally {
				pinningLatest = false
			}
		}
	}
	var compactionUnresolved by remember { mutableStateOf(false) }
	LaunchedEffect(mirrorRevision, active) {
		compactionUnresolved =
			active != null && repository.queuedChanges(setOf("session.compact")).any { change ->
				change.payload.string("sessionId") == active
			}
	}
	var contextUsage by remember { mutableStateOf<Long?>(null) }
	LaunchedEffect(liveRevision, mirrorRevision, active, compactionUnresolved) {
		contextUsage = if (compactionUnresolved) null else withContext(Dispatchers.IO) { controller.contextUsageTokens() }
	}
	val activeName = activeSession?.name ?: "New chat"
	val runRowsFlow = remember(repository) { repository.observeRows("runs") }
	val runRows by runRowsFlow.collectAsState(emptyList())
	val liveRuns = controller.activeLiveRuns()
	val running =
		remember(runRows, active, liveRevision, liveRuns) {
			if (active == null) {
				false
			} else {
				val liveRunId = controller.activeLiveRunId(active)
				val liveRunRow = liveRunId?.let { id -> runRows.firstOrNull { it.string("id") == id } }
				val liveRunStillActive =
					liveRunId != null &&
						!controller.isLiveRunFinished(liveRunId) &&
						(liveRunRow == null || liveRunRow.string("status") == "running")
				liveRunStillActive ||
					runRows.any { row ->
						val runId = row.string("id")
						row.string("ref_id") == active &&
							row.string("status") == "running" &&
							(runId == null || !controller.isLiveRunFinished(runId))
					}
			}
		}
	val chatStartPending = controller.hasPendingChatSend(active)
	val composerBlockedByPendingSend = isComposerBlocked(chatStartPending)
	SideEffect {
		onHeaderStateChanged(
			ChatHeaderState(
				hasActiveChat = active != null,
				archived = activeSession?.archived == true,
				isPrivate = activeSession?.isPrivate == true,
				locked = activeLocked,
			),
		)
	}
	LaunchedEffect(headerAction, historyLoading) {
		if (headerAction == ChatHeaderAction.NONE) return@LaunchedEffect
		if (historyLoading && headerAction in setOf(ChatHeaderAction.RENAME, ChatHeaderAction.ARCHIVE)) return@LaunchedEffect
		when (headerAction) {
			ChatHeaderAction.NONE -> return@LaunchedEffect
			ChatHeaderAction.NEW_CHAT -> {
				val opened = withContext(Dispatchers.IO) { controller.newChat() }
				if (opened) {
					val restored = withContext(Dispatchers.IO) {
						Triple(controller.draft(), controller.draftImages(), controller.draftExternalContexts())
					}
					draft = restored.first
					draftImages = restored.second
					draftExternalContexts = restored.third
					sendFeedback = null
					sendFailed = false
				} else {
					sendFeedback = "Couldn’t save the new chat locally. Free storage and try again."
					sendFailed = true
				}
			}
			ChatHeaderAction.SETTINGS -> chatSettingsDialog = true
			ChatHeaderAction.RENAME -> {
				if (active != null) {
					val value = repository.loadDraft(chatRenameDraftKey(active)) ?: activeName
					if (repository.replaceDrafts(mapOf(chatRenameDraftKey(active) to value)).isSuccess) {
						renameValue = value
						chatActionError = null
						rename = true
					} else {
						sendFeedback = "Couldn’t save the rename draft locally. Free storage and try again."
						sendFailed = true
					}
				}
			}
			ChatHeaderAction.CHOOSE_AGENT -> if (active != null) {
				chatActionError = null
				agentDialog = true
			}
			ChatHeaderAction.USE_SKILL -> skillDialog = true
			ChatHeaderAction.COMPACT -> {
				active?.let {
					if (repository.mutate("session.compact", buildJsonObject { put("sessionId", it) }).isSuccess) {
						withContext(Dispatchers.IO) { controller.clearContextUsage() }
					} else {
						sendFeedback = "Couldn’t queue chat compaction. Try again."
						sendFailed = true
					}
				}
			}
			ChatHeaderAction.CLEAR -> if (active != null) {
				chatActionError = null
				clearSession = true
			}
			ChatHeaderAction.MAKE_PRIVATE -> if (active != null) {
				privacyPassword = ""
				privacyConfirmation = ""
				privacyError = null
				privacyDialog = ChatHeaderAction.MAKE_PRIVATE
			}
			ChatHeaderAction.UNLOCK -> if (active != null) {
				privacyPassword = ""
				privacyConfirmation = ""
				privacyError = null
				privacyDialog = ChatHeaderAction.UNLOCK
			}
			ChatHeaderAction.LOCK -> if (active != null) {
				scope.launch {
					val result = repository.read("sessions.lock", buildJsonObject { put("sessionId", active) })
					if (result.isSuccess) {
						messages = emptyList()
						DataSyncService.INSTANCE?.nudge()
					} else {
						sendFeedback = "Couldn’t lock this chat. Try again."
						sendFailed = true
					}
				}
			}
			ChatHeaderAction.MAKE_PUBLIC -> if (active != null) {
				scope.launch {
					if (repository.read("sessions.public", buildJsonObject { put("sessionId", active) }).isSuccess) {
						DataSyncService.INSTANCE?.nudge()
					} else {
						sendFeedback = "Couldn’t remove privacy. Try again."
						sendFailed = true
					}
				}
			}
			ChatHeaderAction.ARCHIVE -> {
				active?.let {
					val archiving = activeSession?.archived != true
					if (repository.mutate("session.archive", buildJsonObject { put("sessionId", it); put("archived", archiving) }).isSuccess) {
						if (archiving && !withContext(Dispatchers.IO) { controller.newChat() }) {
							sendFeedback = "Archive queued, but Clara couldn’t open a new chat locally. Try New chat again."
							sendFailed = true
						}
					} else {
						sendFeedback = "Couldn’t queue the archive change. Try again."
						sendFailed = true
					}
				}
			}
			ChatHeaderAction.DELETE -> if (active != null) {
				chatActionError = null
				deleteSession = true
			}
		}
		onHeaderActionHandled()
	}
	val hasComposerContent = draft.isNotBlank() || draftImages.isNotEmpty() || draftExternalContexts.isNotEmpty()
	val stopAction = running && !hasComposerContent
	fun performComposerAction() {
		if (activeLocked) return
		if (composerBlockedByPendingSend) {
			sendFeedback = "Waiting for Clara to accept this message"
			return
		}
		dismissInput()
		sendFeedback = null
		sendFailed = false
		val actionRevision = composerRevision
		val actionText = draft.trim()
		val actionImages = draftImages
		val actionExternalContexts = draftExternalContexts
		val actionSkillId = selectedSkillId
		scope.launch {
			if (stopAction && active != null) {
				if (repository.mutate("chat.stop", buildJsonObject { put("sessionId", active) }).isFailure) {
					sendFeedback = "Couldn’t queue the stop request. Try again."
					sendFailed = true
				}
				return@launch
			}
			if (!hasComposerContent || pendingUploads.isNotEmpty()) return@launch
			val result = clara.app.ui.DurableUiWrites.runOrdered(composerWriteLane) {
				withContext(Dispatchers.IO) {
					if (running && active != null) {
						controller.steerResult(actionText, actionImages, actionExternalContexts)
					} else {
						controller.sendResult(actionText, actionImages, actionSkillId, actionExternalContexts)
					}
				}
			}
			if (result.queued) {
				sendFeedback = if (running) "Direction queued" else null
				composerDraftWriteFailed = false
				if (composerRevision == actionRevision) {
					draft = ""
					draftImages = emptyList()
					draftExternalContexts = emptyList()
					if (!running) selectedSkillId = null
				}
			} else {
				sendFeedback = chatWriteFailureMessage(result.failure, "message")
				sendFailed = true
			}
		}
	}

	Column(Modifier.fillMaxSize()) {
		if (historyLoading) {
			Box(
				Modifier.weight(1f).fillMaxWidth().semantics { contentDescription = "Loading chat history" },
				contentAlignment = Alignment.Center,
			) {
				CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
			}
		} else if (activeLocked) {
			Column(
				Modifier.weight(1f).fillMaxWidth().padding(28.dp),
				verticalArrangement = Arrangement.Center,
			) {
				Text("Private chat locked", style = MaterialTheme.typography.headlineSmall)
				Text(
					"Unlock this chat to show its name and messages.",
					style = MaterialTheme.typography.bodyLarge,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		} else if (messages.isEmpty()) {
			Column(
				Modifier.weight(1f).fillMaxWidth().pointerInput(Unit) { detectTapGestures { dismissInput() } }.padding(28.dp),
				verticalArrangement = Arrangement.Center,
			) {
				Text("What are we working on?", style = MaterialTheme.typography.headlineSmall)
				Text(
					"Ask Clara, continue an old thread, or work with the tools on your box.",
					style = MaterialTheme.typography.bodyLarge,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
		} else {
			LazyColumn(
				modifier = Modifier.weight(1f).fillMaxWidth().pointerInput(Unit) { detectTapGestures { dismissInput() } },
				state = messageListState,
				reverseLayout = true,
				verticalArrangement = Arrangement.spacedBy(6.dp),
			) {
				items(messages.asReversed(), key = { it.id }) { message ->
					val contextSummary = message.contextSummary
					if (contextSummary != null) {
						ContextSummaryDivider(contextSummary.sourceMessageCount)
					} else ChatMessageRow(
						repository = repository,
						message = message,
						imageActions = attachmentActions,
						audioPlayer = voiceNotePlayer,
						reaction = message.id.toIntOrNull()?.let(reactions::get),
						editable = !running && message.role == "user" && message.id.toLongOrNull() != null,
						showDelivery =
							message.delivery != null &&
								(message.delivery != ChatDelivery.DELIVERED || message.id == lastUserMessageId),
						connected = connection.connected,
						replying = running && message.id == lastUserMessageId,
						onEdit = {
							val sessionId = active
							if (sessionId != null) {
								scope.launch {
									val draftKey = chatEditDraftKey(sessionId, message.id)
									val value = repository.loadDraft(draftKey) ?: message.content
									if (repository.replaceDrafts(
										mapOf(
											chatEditActiveKey(sessionId) to message.id,
											draftKey to value,
										),
									).isSuccess) {
									editingMessage = message
									editText = value
									editActionError = null
									sendFeedback = null
									sendFailed = false
								} else {
									sendFeedback = "Couldn’t save this edit draft locally. Free storage and try again."
									sendFailed = true
									}
								}
							}
						},
						onReact = { messageId, type ->
							scope.launch {
								val selected = reactions[messageId]
								val op = if (selected == type) "message.reaction.clear" else "message.react"
								val payload = buildJsonObject {
									put("messageId", messageId)
									active?.let { put(LOCAL_REACTION_SESSION_ID, it) }
									if (op == "message.react") put("type", type)
								}
								if (repository.mutate(op, payload).isSuccess) {
								reactions = if (selected == type) reactions - messageId else reactions + (messageId to type)
								if (sendFeedback == "Couldn’t save the reaction locally. Try again.") {
									sendFeedback = null
									sendFailed = false
								}
							} else {
								sendFeedback = "Couldn’t save the reaction locally. Try again."
								sendFailed = true
								}
							}
						},
						onRetryDelivery = { scope.launch { withContext(Dispatchers.IO) { controller.retryDelivery(message.id) } } },
					)
				}
			}
		}
		if (selectedSkill != null) {
			Surface(
				shape = MaterialTheme.shapes.small,
				color = MaterialTheme.colorScheme.secondaryContainer,
				modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
			) {
				Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 10.dp)) {
					Text("Next message uses ${selectedSkill.name}", modifier = Modifier.weight(1f))
					IconButton(onClick = { selectedSkillId = null }) {
						Icon(Icons.Outlined.Close, contentDescription = "Remove selected skill")
					}
				}
			}
		}
		if (!activeLocked && draftImages.isNotEmpty()) {
			FlowRow(
				modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
				horizontalArrangement = Arrangement.spacedBy(6.dp),
				verticalArrangement = Arrangement.spacedBy(6.dp),
			) {
				draftImages.forEach { image ->
					Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.secondaryContainer) {
						Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 10.dp)) {
							Text(image.filename, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 210.dp))
							IconButton(onClick = { scope.launch { setImages(draftImages.filterNot { it.assetId == image.assetId }) } }) {
								Icon(Icons.Outlined.Close, contentDescription = "Remove ${image.filename}")
							}
						}
					}
				}
			}
		}
		if (!activeLocked && draftExternalContexts.isNotEmpty()) {
			FlowRow(
				modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
				horizontalArrangement = Arrangement.spacedBy(6.dp),
				verticalArrangement = Arrangement.spacedBy(6.dp),
			) {
				draftExternalContexts.forEach { external ->
					Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.secondaryContainer) {
						Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 10.dp)) {
							Text(external.label, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 210.dp))
							IconButton(
								onClick = { scope.launch { setExternalContexts(draftExternalContexts.filterNot { it == external }) } },
							) { Icon(Icons.Outlined.Close, contentDescription = "Remove ${external.label}") }
						}
					}
				}
			}
		}
		pendingUploads.forEach { pending ->
			UploadQueueCard(
				pending = pending,
				active = activeUpload?.uploadId == pending.uploadId,
				sent = uploadSent,
				total = uploadTotal,
				onRetry = { startUpload(pending) },
				onDiscard = { discardUpload(pending) },
			)
		}
		if (voiceNoteState !is VoiceNoteState.Idle || (voiceNoteState as? VoiceNoteState.Idle)?.notice != null) {
			VoiceNoteComposerStrip(
				state = voiceNoteState,
				player = voiceNotePlayer,
				onPause = voiceNoteRecorder::pause,
				onResume = voiceNoteRecorder::resume,
				onFinish = voiceNoteRecorder::finish,
				onAdd = ::stageVoiceNote,
				onDiscard = {
					voiceNotePlayer.stop()
					voiceNoteRecorder.discard()
				},
				addEnabled = activeUpload == null,
			)
		}
		if (meetingRecordingState !is MeetingRecordingState.Idle || (meetingRecordingState as? MeetingRecordingState.Idle)?.notice != null) {
			MeetingRecordingComposerStrip(
				state = meetingRecordingState,
				player = voiceNotePlayer,
				onPause = meetingRecorder::pause,
				onResume = meetingRecorder::resume,
				onFinish = meetingRecorder::finish,
				onRetry = meetingRecorder::retryFinalization,
				onRename = { recording, title ->
					scope.launch { runCatching { meetingRecorder.rename(recording, title) }
						.onSuccess { renamed ->
							val key = meetingTitleDraftKey(recording.id)
							if (shouldClearMeetingTitleDraft(repository.loadSensitiveDraft(key), title, renamed.title)) {
								saveMeetingDraft(key, null, "finish renaming the meeting recording")
							}
						}
						.onFailure {
							captureError = "Couldn’t rename the meeting recording: ${it.message ?: "storage unavailable"}"
							captureErrorOffersSettings = false
						}
					}
				},
				titleDraft = meetingReviewTitleDraft,
				onTitleDraftChanged = { recording, title ->
					meetingReviewTitleDraft = title
					scope.launch { saveMeetingDraft(meetingTitleDraftKey(recording.id), title, "save the meeting title") }
					true
				},
				onAdd = ::stageMeetingRecording,
				onDiscard = {
					val ready = (meetingRecordingState as? MeetingRecordingState.Ready)?.recording
					scope.launch {
						if (ready == null || saveMeetingDraft(meetingTitleDraftKey(ready.id), null, "discard the meeting recording")) {
							voiceNotePlayer.stop()
							meetingRecorder.discard()
						}
					}
				},
				addEnabled = activeUpload == null,
			)
		}
		if (screenRecordingState !is ScreenRecordingState.Idle || (screenRecordingState as? ScreenRecordingState.Idle)?.notice != null) {
			ScreenRecordingComposerStrip(
				state = screenRecordingState,
				onPause = screenRecorder::pause,
				onResume = screenRecorder::resume,
				onFinish = screenRecorder::finish,
				onPreview = { previewRecording = it },
				onAdd = ::stageScreenRecording,
				onDiscard = {
					previewRecording = null
					screenRecorder.discard()
				},
				addEnabled = activeUpload == null,
			)
		}
		uploadError?.let {
			Row(
				modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
				if (textReviewRecoveryPending) {
					TextButton(onClick = { textReviewRecoveryAttempt += 1 }) { Text("Retry cleanup") }
				}
			}
		}
		invocationError?.let {
			Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = 12.dp))
		}
		sendFeedback?.let {
			Text(
				it,
				color = if (sendFailed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
				style = MaterialTheme.typography.labelMedium,
				modifier = Modifier.padding(horizontal = 12.dp),
			)
		}
		ocrProgress?.let { progress ->
			Row(
				Modifier.fillMaxWidth().padding(horizontal = 12.dp),
				verticalAlignment = Alignment.CenterVertically,
			) {
				CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp)
				Text(progress, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(start = 8.dp).weight(1f))
				if (ocrJob != null) TextButton(onClick = { ocrJob?.cancel() }) { Text("Stop") }
			}
		}
		Row(
			Modifier.fillMaxWidth().padding(10.dp),
			verticalAlignment = Alignment.Bottom,
			horizontalArrangement = Arrangement.spacedBy(8.dp),
		) {
			IconButton(
				onClick = { dismissInput(); showAttachmentSources = true },
				enabled = !activeLocked && activeUpload == null && !composerBlockedByPendingSend,
			) {
				if (activeUpload != null) CircularProgressIndicator(Modifier.size(24.dp))
				else Icon(Icons.Outlined.AttachFile, contentDescription = "Attach files")
			}
			OutlinedTextField(
				label = if (voiceStatus?.label != null) {
					{
						Row(
							modifier = Modifier.clickable(role = Role.Button) {
								active?.let { sessionId ->
									pausedVoiceChats = if (voicePaused) pausedVoiceChats - sessionId else pausedVoiceChats + sessionId
								}
							}.semantics { contentDescription = if (voicePaused) "Resume listening" else "Pause listening" },
							verticalAlignment = Alignment.CenterVertically,
							horizontalArrangement = Arrangement.spacedBy(6.dp),
						) {
							Icon(
								if (voiceStatus.phase == "paused" || voiceStatus.error.isNotEmpty()) Icons.Outlined.MicOff else Icons.Outlined.Mic,
								contentDescription = null,
								modifier = Modifier.size(14.dp),
							)
							Text(voiceStatus.label.orEmpty())
						}
					}
				} else null,
				supportingText = if (!voiceStatus?.preview.isNullOrEmpty() && draft.isNotEmpty()) {
					{ Text(voiceStatus.preview, modifier = Modifier.semantics { contentDescription = "Live voice transcript" }) }
				} else null,
				value = if (activeLocked) "" else draft,
				enabled = !activeLocked && !composerBlockedByPendingSend,
				onValueChange = {
					draft = it
					composerRevision += 1
					sendFeedback = null
					sendFailed = false
					val next = it
					clara.app.ui.DurableUiWrites.launchOrdered(composerWriteLane) {
						val saved = saveComposerDraft(next, draftImages, selectedSkillId, draftExternalContexts)
						if (!saved.queued) reportComposerDraftFailure(saved)
						else if (composerDraftWriteFailed) {
							sendFeedback = null
							sendFailed = false
							composerDraftWriteFailed = false
						}
					}
				},
				modifier =
					Modifier
						.weight(1f)
						.focusRequester(composerFocus)
						.onPreviewKeyEvent { event ->
							val shortcut = event.key == Key.Enter && (event.isCtrlPressed || event.isMetaPressed)
							if (!shortcut) {
								false
							} else {
								if (event.type == KeyEventType.KeyUp && hasComposerContent && pendingUploads.isEmpty()) {
									performComposerAction()
								}
								true
							}
						},
				placeholder = {
					Text(
						when {
							activeLocked -> "Unlock this chat to continue…"
							voiceStatus?.preview?.isNotEmpty() == true -> voiceStatus.preview
							chatStartPending -> "Waiting for Clara to accept this message…"
							composerBlockedByPendingSend -> "Waiting for Clara to accept this message…"
							running -> "Steer Clara…"
							else -> "Message Clara…"
						},
					)
				},
				minLines = 1,
				maxLines = 6,
				keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
				keyboardActions =
					KeyboardActions(
						onSend = {
							if (hasComposerContent && pendingUploads.isEmpty()) performComposerAction()
						},
					),
			)
			FilledIconButton(
				onClick = ::performComposerAction,
				enabled =
					!activeLocked && !composerBlockedByPendingSend &&
						(if (stopAction) active != null else hasComposerContent && pendingUploads.isEmpty()),
			) {
				if (stopAction) Icon(Icons.Outlined.StopCircle, contentDescription = "Stop Clara")
				else Icon(Icons.AutoMirrored.Outlined.Send, contentDescription = if (running) "Steer Clara" else "Send message")
			}
		}
	}
	if (showAttachmentSources) {
		AttachmentSourceSheet(
			onDismiss = { showAttachmentSources = false },
			onTakePhoto = ::requestPhoto,
			onScanDocument = ::requestDocument,
			onScanQr = ::requestQr,
			onReadText = {
				showAttachmentSources = false
				if (requestOcrImages != null) {
					requestOcrImages { uris ->
						if (uris.isNotEmpty()) {
							scope.launch {
								val selection = attachmentSelection(uris)
								val (staged, failures) = prepareCandidates(selection.uris.map { AttachmentCandidate(it, "image/*") })
								uploadError = attachmentSelectionMessage(selection.omittedCount, failures)
								enqueueStaged(staged)
								beginOcr(selection.uris, if (selection.uris.size == 1) "Image text" else "${selection.uris.size} image pages")
							}
						}
					}
				} else {
					ocrImagePicker.launch(arrayOf("image/*"))
				}
			},
			onRecordVoiceNote = ::requestVoiceNote,
			onRecordMeeting = ::requestMeetingRecording,
			onRecordScreen = ::requestScreenRecording,
			onChooseFiles = {
				showAttachmentSources = false
				if (requestAttachments != null) requestAttachments(::stageSelectedAttachments)
				else attachmentPicker.launch(arrayOf("*/*"))
			},
		)
	}
	if (showMeetingConsent) {
		MeetingConsentDialog(
			title = meetingTitle,
				onTitleChanged = { next ->
					meetingTitle = next
					scope.launch { saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, next, "save the meeting title") }
			},
			onStart = ::startMeetingRecording,
				onDismiss = {
					scope.launch {
						if (saveMeetingDraft(MEETING_CONSENT_TITLE_DRAFT_KEY, null, "dismiss the meeting recording request")) {
							showMeetingConsent = false
						}
					}
			},
		)
	}
	previewRecording?.let { recording ->
		ScreenRecordingPreviewDialog(recording = recording, onDismiss = { previewRecording = null })
	}
	if (showQrScanner) {
		ChatQrScannerOverlay(
			onResult = ::acceptQr,
			onError = { error ->
				showQrScanner = false
				captureError = "The camera could not scan a QR code: $error"
				captureErrorOffersSettings = false
			},
			onCancel = { showQrScanner = false },
		)
	}
	textReview?.let { review ->
		TextContextReviewDialog(
			review = review,
			text = reviewText,
			onTextChanged = {
				reviewText = it
				captureError = null
				val id = textReviewId
				val next = it
				if (id != null) clara.app.ui.DurableUiWrites.launch {
					if (repository.replaceDrafts(mapOf(textReviewDraftKey(id) to next)).isFailure) {
						captureError = "Couldn’t save the reviewed text locally. Free storage and try again."
						captureErrorOffersSettings = false
					} else if (captureError == "Couldn’t save the reviewed text locally. Free storage and try again.") captureError = null
				}
			},
			onAdd = {
				scope.launch {
					val completedReviewId = textReviewId
					val contextPart =
					ChatPart.ExternalContext(
						source = review.source,
						label = review.label,
						uri = "android://${review.source}/${UUID.randomUUID()}",
						text = reviewText.trim(),
						capturedAt = review.capturedAt,
					)
					val cleanup =
					completedReviewId?.let {
						mapOf(
							TEXT_REVIEW_ACTIVE_DRAFT_KEY to null,
							textReviewDraftKey(it) to null,
							TEXT_REVIEW_CLEANUP_DRAFT_KEY to it,
						)
					}.orEmpty()
					if (setExternalContexts(draftExternalContexts + contextPart, cleanup)) {
					textReviewId = null
					textReview = null
					reviewText = ""
					if (completedReviewId != null) {
						textReviewCleanupId = completedReviewId
					}
					}
				}
			},
			onDismiss = {
				scope.launch {
					val dismissedReviewId = textReviewId
					val discarded =
					dismissedReviewId != null &&
						repository.replaceDrafts(
							mapOf(
								TEXT_REVIEW_ACTIVE_DRAFT_KEY to null,
								textReviewDraftKey(dismissedReviewId) to null,
								TEXT_REVIEW_CLEANUP_DRAFT_KEY to dismissedReviewId,
							),
						).isSuccess
					if (discarded) {
					textReviewId = null
					textReviewCleanupId = dismissedReviewId
					textReview = null
					reviewText = ""
				} else {
					captureError = "Couldn’t discard the pending text review locally. Free storage and try again."
					captureErrorOffersSettings = false
					}
				}
			},
		)
	}
	captureError?.let { message ->
		CaptureErrorDialog(
			message = message,
			offerSettings = captureErrorOffersSettings,
			onOpenSettings = {
				captureError = null
				captureErrorOffersSettings = false
				context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
			},
			onDismiss = { captureError = null; captureErrorOffersSettings = false },
		)
	}
	if (skillDialog) {
		AlertDialog(
			onDismissRequest = { skillDialog = false },
			title = { Text("Skill for the next message") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					if (skills.isEmpty()) {
						Text("No enabled skills are available.")
					} else {
						LazyColumn {
							items(skills, key = { it.id }) { skill ->
							Row(
								Modifier.fillMaxWidth().clickable {
									selectedSkillId = skill.id
									skillDraftError = null
									skillDialog = false
									}.padding(vertical = 8.dp),
									verticalAlignment = Alignment.CenterVertically,
								) {
									RadioButton(selected = skill.id == selectedSkillId, onClick = null)
									Column(Modifier.weight(1f)) {
										Text(skill.name)
										if (skill.description.isNotBlank()) {
											Text(skill.description, color = MaterialTheme.colorScheme.onSurfaceVariant)
										}
									}
								}
							}
						}
					}
					skillDraftError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {},
			dismissButton = { TextButton(onClick = { skillDialog = false }) { Text("Cancel") } },
		)
	}

	if (privacyDialog == ChatHeaderAction.MAKE_PRIVATE || privacyDialog == ChatHeaderAction.UNLOCK) {
		val protecting = privacyDialog == ChatHeaderAction.MAKE_PRIVATE
		val passwordsMatch = !protecting || privacyPassword == privacyConfirmation
		AlertDialog(
			onDismissRequest = { privacyDialog = null; privacyError = null },
			title = { Text(if (protecting) "Make chat private" else "Unlock private chat") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text(
						if (protecting) "The chat name and messages will remain hidden in Clara until it is unlocked."
						else "Enter this chat’s password to show its name and messages.",
					)
					OutlinedTextField(
						value = privacyPassword,
						onValueChange = { privacyPassword = it; privacyError = null },
						label = { Text("Password") },
						visualTransformation = PasswordVisualTransformation(),
						singleLine = true,
					)
					if (protecting) {
						OutlinedTextField(
							value = privacyConfirmation,
							onValueChange = { privacyConfirmation = it; privacyError = null },
							label = { Text("Confirm password") },
							visualTransformation = PasswordVisualTransformation(),
							singleLine = true,
							isError = privacyConfirmation.isNotEmpty() && !passwordsMatch,
						)
					}
					privacyError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
				Button(
					onClick = {
						val sessionId = active ?: return@Button
						scope.launch {
							if (protecting) {
								val result = repository.read(
									"sessions.private",
									buildJsonObject { put("sessionId", sessionId); put("password", privacyPassword) },
								)
								if (result.isSuccess) {
									privacyDialog = null
									messages = emptyList()
									DataSyncService.INSTANCE?.nudge()
								} else {
									privacyError = "Couldn’t make this chat private. Try again."
								}
							} else {
								val result = repository.read(
									"sessions.unlock",
									buildJsonObject { put("sessionId", sessionId); put("password", privacyPassword) },
								)
								if (result.isSuccess) {
									privacyDialog = null
									DataSyncService.INSTANCE?.nudge()
								} else {
									privacyError = "Incorrect password"
								}
							}
						}
					},
					enabled = privacyPassword.isNotEmpty() && passwordsMatch,
				) { Text(if (protecting) "Make private" else "Unlock") }
			},
			dismissButton = {
				TextButton(onClick = { privacyDialog = null; privacyError = null }) { Text("Cancel") }
			},
		)
	}

	if (rename) {
		AlertDialog(
			onDismissRequest = {
				chatActionError = null
				rename = false
			},
			title = { Text("Rename chat") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					OutlinedTextField(
						renameValue,
						{ next ->
							renameValue = next
							chatActionError = null
							val sessionId = active
							if (sessionId != null) clara.app.ui.DurableUiWrites.launch {
								if (repository.replaceDrafts(mapOf(chatRenameDraftKey(sessionId) to next)).isFailure) {
									chatActionError = "Couldn’t save this rename draft locally. Free storage and try again."
								} else if (chatActionError?.startsWith("Couldn’t save this rename draft") == true) chatActionError = null
							}
						},
						label = { Text("Name") },
					)
					chatActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
					Button(
						onClick = {
							val sessionId = active ?: return@Button
							scope.launch { if (
								repository.mutateWithDraftUpdates(
								"session.rename",
								buildJsonObject { put("sessionId", sessionId); put("name", renameValue.trim()) },
								mapOf(chatRenameDraftKey(sessionId) to null),
							).isSuccess
						) {
							chatActionError = null
							rename = false
							} else {
								chatActionError = "Couldn’t save the rename locally. Try again."
							} }
					},
					enabled = renameValue.isNotBlank(),
				) { Text("Save") }
			},
				dismissButton = {
					TextButton(onClick = {
						val sessionId = active
						scope.launch { if (sessionId != null && repository.replaceDrafts(mapOf(chatRenameDraftKey(sessionId) to null)).isSuccess) {
						chatActionError = null
						rename = false
						} else {
							chatActionError = "Couldn’t discard the rename draft locally. Free storage and try again."
						} }
				}) { Text("Cancel") }
			},
		)
	}
	if (deleteSession) {
		AlertDialog(
			onDismissRequest = { chatActionError = null; deleteSession = false },
			title = { Text("Delete this chat?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("The conversation and its messages will be removed from Clara.")
					chatActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
				confirmButton = {
					TextButton(onClick = {
						val sessionId = active ?: return@TextButton
						scope.launch { if (repository.mutate("session.delete", buildJsonObject { put("sessionId", sessionId) }).isSuccess) {
							val openedNewChat = withContext(Dispatchers.IO) { controller.newChat() }
						chatActionError = null
						deleteSession = false
						if (!openedNewChat) {
							sendFeedback = "Deletion queued, but Clara couldn’t open a new chat locally. Try New chat again."
							sendFailed = true
						}
						} else {
							chatActionError = "Couldn’t save the deletion locally. Try again."
						} }
				}) { Text("Delete", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { chatActionError = null; deleteSession = false }) { Text("Cancel") } },
		)
	}
	if (clearSession) {
		AlertDialog(
			onDismissRequest = { chatActionError = null; clearSession = false },
			title = { Text("Clear this chat?") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
					Text("All messages and reactions in this chat will be removed. The chat itself will remain.")
					chatActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
				confirmButton = {
					TextButton(onClick = {
						val sessionId = active ?: return@TextButton
						scope.launch { if (repository.mutate("session.clear", buildJsonObject { put("sessionId", sessionId) }).isSuccess) {
							withContext(Dispatchers.IO) { controller.clearContextUsage() }
						chatActionError = null
						clearSession = false
						} else {
							chatActionError = "Couldn’t save the clear action locally. Try again."
						} }
				}) { Text("Clear", color = MaterialTheme.colorScheme.error) }
			},
			dismissButton = { TextButton(onClick = { chatActionError = null; clearSession = false }) { Text("Cancel") } },
		)
	}
	if (chatSettingsDialog) {
		fun updateVoice(tts: Boolean? = null, mode: String? = null) {
			val sessionId = active ?: return
			val payload = buildJsonObject {
				put("sessionId", sessionId)
				tts?.let { put("tts_enabled", it) }
				mode?.let { put("listening_mode", it) }
			}
			scope.launch {
				if (repository.mutate("session.voice", payload).isFailure) chatSettingsError = "Could not save chat voice settings" else chatSettingsError = null
			}
		}

		AlertDialog(
			onDismissRequest = { chatSettingsDialog = false },
			title = { Text("Chat settings") },
			text = {
				LazyColumn(verticalArrangement = Arrangement.spacedBy(14.dp)) {

					item {
						Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
							Text("Use TTS on this chat", modifier = Modifier.weight(1f))
							Switch(checked = activeSession?.ttsEnabled == true, onCheckedChange = { updateVoice(tts = it) }, enabled = activeSession != null && !activeLocked && !activeSession.archived)
						}
						Text("Tell Clara you prefer audio replies. She chooses when to generate speech. Playback follows Settings.", style = MaterialTheme.typography.bodySmall)
						Text("Wake word", style = MaterialTheme.typography.titleSmall)
						listOf("disabled" to "Disabled", "wake" to "Enabled", "always-on" to "Always-on").forEach { (mode, label) ->
							Row(Modifier.fillMaxWidth().clickable(enabled = activeSession != null && !activeLocked && !activeSession.archived) { updateVoice(mode = mode) }, verticalAlignment = Alignment.CenterVertically) {
								RadioButton(selected = (activeSession?.listeningMode ?: "disabled") == mode, onClick = null, enabled = activeSession != null && !activeLocked && !activeSession.archived)
								Text(label)
							}
						}
						Text("Always-on streams speech and sends each utterance after a pause, without a wake word. Only the currently open chat listens. Leaving this chat pauses capture. Microphone and wake phrase are configured in Settings.", style = MaterialTheme.typography.bodySmall)
					}
					item {
						Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
							Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
								Text("Temperature", style = MaterialTheme.typography.titleSmall)
								Text(String.format(Locale.ROOT, "%.2f", temperature), fontFamily = FontFamily.Monospace)
							}
							Slider(
								value = temperature.toFloat(),
								onValueChange = {
									temperature = it.toDouble()
									chatSettingsError = null
									val next = it.toDouble()
									clara.app.ui.DurableUiWrites.launch {
										if (!withContext(kotlinx.coroutines.NonCancellable + Dispatchers.IO) { controller.updateTemperature(next) }) {
											chatSettingsError = "Couldn’t save chat temperature locally. Free storage and try again."
										} else chatSettingsError = null
									}
								},
								valueRange = 0f..2f,
								steps = 39,
								modifier = Modifier.semantics { contentDescription = "Temperature" },
							)
						}
					}
					item {
						Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
							Text("Context", style = MaterialTheme.typography.titleSmall)
							Text(formatChatContext(contextUsage, chatSettings.contextWindow), color = MaterialTheme.colorScheme.onSurfaceVariant)
						}
					}
					item { Text("Model", style = MaterialTheme.typography.titleSmall) }
					if (chatSettings.models.isEmpty()) {
						item { Text("No models reported by Clara.", color = MaterialTheme.colorScheme.onSurfaceVariant) }
					} else {
						items(chatSettings.models, key = { it }) { model ->
							Row(
								Modifier.fillMaxWidth().clickable {
									val payload = buildJsonObject {
										put("scope", "device")
										put("patch", buildJsonObject { put("defaultModel", model) })
									}
									scope.launch { if (repository.mutate("settings.update", payload).isSuccess) {
										chatSettings = chatSettings.copy(defaultModel = model)
										chatSettingsError = null
									} else {
										chatSettingsError = "Could not queue the model change"
									} }
								}.padding(vertical = 6.dp),
								verticalAlignment = Alignment.CenterVertically,
							) {
								RadioButton(selected = model == chatSettings.defaultModel, onClick = null)
								Text(model, modifier = Modifier.weight(1f))
							}
						}
					}
					chatSettingsError?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
				}
			},
			confirmButton = { TextButton(onClick = { chatSettingsDialog = false }) { Text("Done") } },
		)
	}
	editingMessage?.let { message ->
		val images = message.parts.filterIsInstance<ChatPart.Image>()
		val externalContexts = message.parts.filterIsInstance<ChatPart.ExternalContext>()
		val sessionId = active
		val editDraftKey = sessionId?.let { chatEditDraftKey(it, message.id) }
		fun closeEdit() {
			editActionError = null
			editingMessage = null
		}
		AlertDialog(
			onDismissRequest = ::closeEdit,
			title = { Text("Edit and resend") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
						OutlinedTextField(
							editText,
							{ next ->
								editText = next
								editActionError = null
								if (editDraftKey != null) clara.app.ui.DurableUiWrites.launch {
									if (repository.replaceDrafts(mapOf(editDraftKey to next)).isFailure) {
										editActionError = "Couldn’t save this edit draft locally. Free storage and try again."
									} else if (editActionError?.startsWith("Couldn’t save this edit draft") == true) editActionError = null
								}
						},
						label = { Text("Message") },
						modifier = Modifier.fillMaxWidth(),
						minLines = 3,
					)
					if (images.isNotEmpty()) Text("${images.size} image attachment${if (images.size == 1) "" else "s"} will be kept")
					if (externalContexts.isNotEmpty()) Text("Screen context will be kept")
					Text("Later messages will be replaced by Clara's new reply.", color = MaterialTheme.colorScheme.onSurfaceVariant)
					editActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
				}
			},
			confirmButton = {
					Button(
						onClick = {
							scope.launch { if (withContext(Dispatchers.IO) { controller.editAndResend(message.id, editText, images, selectedSkillId, externalContexts) }) {
							selectedSkillId = null
							closeEdit()
							} else {
								editActionError = "Couldn’t save the edited message locally. Try again."
							} }
					},
					enabled = editText.isNotBlank() || images.isNotEmpty() || externalContexts.isNotEmpty(),
				) { Text("Resend") }
			},
				dismissButton = {
					Row {
						TextButton(onClick = {
							scope.launch { if (withContext(Dispatchers.IO) { controller.truncateBefore(message.id) }) {
							closeEdit()
							} else {
								editActionError = "Couldn’t save the history change locally. Try again."
							} }
						}) { Text("Revert here") }
						TextButton(onClick = {
							scope.launch { if (
							editDraftKey != null &&
								repository.replaceDrafts(
									mapOf(
										editDraftKey to null,
										chatEditActiveKey(sessionId) to null,
									),
								).isSuccess
						) {
							closeEdit()
							} else {
								editActionError = "Couldn’t discard this edit draft locally. Free storage and try again."
							} }
					}) { Text("Cancel") }
				}
			},
		)
	}
	if (agentDialog) {
		fun selectAgent(agentId: String?) {
			val sessionId = active ?: return
			val payload =
				buildJsonObject {
					put("sessionId", sessionId)
					if (agentId == null) put("agentId", kotlinx.serialization.json.JsonNull) else put("agentId", agentId)
				}
			scope.launch { if (repository.mutate("session.agent", payload).isSuccess) {
				chatActionError = null
				agentDialog = false
			} else {
				chatActionError = "Couldn’t save the agent change locally. Try again."
			} }
		}
		AlertDialog(
			onDismissRequest = { chatActionError = null; agentDialog = false },
			title = { Text("Agent for this chat") },
			text = {
				Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
					chatActionError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
					AgentChoiceRow("Default", null) { selectAgent(null) }
					agents.forEach { agent -> AgentChoiceRow(agent.name, agent.id) { selectAgent(agent.id) } }
				}
			},
			confirmButton = {},
			dismissButton = { TextButton(onClick = { chatActionError = null; agentDialog = false }) { Text("Cancel") } },
		)
	}
}

internal fun contextSummaryLabel(sourceMessageCount: Int): String =
	"Earlier context compacted · $sourceMessageCount messages preserved"

@Composable
private fun ContextSummaryDivider(sourceMessageCount: Int) {
	Row(
		Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp)
			.semantics { contentDescription = "Context summary boundary" },
		horizontalArrangement = Arrangement.Center,
	) {
		Text(
			contextSummaryLabel(sourceMessageCount),
			style = MaterialTheme.typography.labelSmall,
			color = MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}

internal fun meetingTitleDraftKey(recordingId: String): String = "meeting:title-draft:$recordingId"

internal fun chatRenameDraftKey(sessionId: String): String = "chat:rename-draft:$sessionId"

internal fun chatEditActiveKey(sessionId: String): String = clara.app.system.chat.chatEditActiveDraftKey(sessionId)

internal fun chatEditDraftKey(sessionId: String, messageId: String): String =
	clara.app.system.chat.chatEditMessageDraftKey(sessionId, messageId)

internal const val MEETING_CONSENT_TITLE_DRAFT_KEY = "meeting:consent-title-draft"

internal fun shouldClearMeetingTitleDraft(
	storedTitle: String?,
	requestedTitle: String,
	renamedTitle: String,
): Boolean = storedTitle == requestedTitle && renamedTitle == requestedTitle

internal fun externalContextFromUpload(
	pending: PendingUpload,
	result: JsonObject,
	capturedAt: Long = pending.file.lastModified().coerceAtLeast(0),
): ChatPart.ExternalContext? {
	if (pending.source != RemoteFileSource.WORKSPACE || pending.purpose != clara.app.system.files.UploadPurpose.CHAT) return null
	val path = result.string("path") ?: pending.path ?: return null
	if (path.isBlank()) return null
	return ChatPart.ExternalContext(
		source = pending.chatContextSource ?: "android_share",
		label = pending.filename,
		uri = "@/$path",
		mimeType = pending.mimeType,
		sizeBytes = pending.file.length().takeIf { it >= 0 },
		text =
			if (pending.chatContextSource == "android_voice_note") {
				val transcript = result.string("transcript")?.trim().orEmpty()
				buildString {
					append("Voice note audio available in Clara Files at @/$path")
					if (transcript.isNotEmpty()) append("\n\nTranscript:\n$transcript")
					else if (result.string("transcriptionStatus") == "no_speech") append("\n\nNo speech was detected in the recording.")
				}
			} else if (pending.chatContextSource == "android_meeting_recording") {
				val transcript = result.string("transcript")?.trim().orEmpty()
				val timestamped = formatMeetingTranscriptSegments(result)
				buildString {
					append("Meeting recording available in Clara Files at @/$path")
					when {
						timestamped.isNotEmpty() -> append("\n\nTime-indexed transcript:\n$timestamped")
						transcript.isNotEmpty() -> append("\n\nTranscript:\n$transcript")
						result.string("transcriptionStatus") == "no_speech" -> append("\n\nNo speech was detected in the meeting.")
					}
				}
			} else if (pending.chatContextSource == "android_screen_recording") {
				"Screen recording available in Clara Files at @/$path. Android’s secure-content redaction was preserved."
			} else {
				"Shared ${pending.mimeType} file available in Clara Files at @/$path"
			},
		capturedAt = capturedAt,
	)
}

internal fun formatMeetingTranscriptSegments(result: JsonObject): String =
	result.arrayValue("segments")
		?.mapNotNull { value ->
			val segment = value as? JsonObject ?: return@mapNotNull null
			val start = segment.long("startMs") ?: return@mapNotNull null
			val end = segment.long("endMs") ?: return@mapNotNull null
			val text = segment.string("text")?.trim().orEmpty()
			if (start < 0L || end < start || text.isBlank()) return@mapNotNull null
			"[${formatTranscriptTime(start)}–${formatTranscriptTime(end)}] $text"
		}
		?.joinToString("\n")
		.orEmpty()

private fun formatTranscriptTime(milliseconds: Long): String {
	val seconds = milliseconds.coerceAtLeast(0L) / 1_000L
	val hours = seconds / 3_600L
	val minutes = seconds % 3_600L / 60L
	val remainder = seconds % 60L
	return if (hours > 0L) "%d:%02d:%02d".format(Locale.ROOT, hours, minutes, remainder)
	else "%02d:%02d".format(Locale.ROOT, minutes, remainder)
}

internal fun uploadFailureMessage(
	pending: PendingUpload,
	error: Throwable?,
): String {
	val reason = error?.message.orEmpty()
	if (!pending.transcribeAudio) return error?.message ?: "Attachment upload failed"
	val meeting = pending.chatContextSource == "android_meeting_recording"
	val item = if (meeting) "meeting recording" else "voice note"
	return when (reason) {
		"transcription_busy" -> "Clara is already transcribing other audio. The $item remains here; retry shortly."
		"transcription_unavailable", "transcription_model_unavailable" ->
			"Clara’s speech model is unavailable on the box. The $item remains here; retry after it is restored."
		"transcription_model_checksum_mismatch" ->
			"Clara refused an unverified speech model. The $item remains here; restore the configured model and retry."
		"transcription_timeout" -> "Transcription took too long. The $item remains here and can be retried."
		"transcription_cancelled" -> "Transcription stopped. The $item remains here and can be retried."
		"audio_too_long" -> if (meeting) "This meeting is longer than the six-hour transcription limit." else "This voice note is longer than the 30-minute transcription limit."
		"audio_size_invalid" -> if (meeting) "This meeting exceeds Clara’s 256 MB transcription limit." else "This voice note exceeds Clara’s 64 MB transcription limit."
		"transcript_too_large", "transcription_output_too_large" ->
			"Clara stopped unusually large transcription output. The $item remains here; retry or discard it."
		"audio_invalid", "unsupported_audio", "transcription_failed" ->
			"Clara could not read this $item. The recording remains here; play it back, then retry or discard it."
		else -> "Couldn’t upload and transcribe the $item${if (reason.isBlank()) "." else ": $reason"}"
	}
}

internal fun parseChatSettings(
	settings: JsonObject?,
	health: JsonObject?,
): ChatSettingsState {
	val defaultModel = settings?.objectValue("device")?.string("defaultModel") ?: settings?.string("defaultModel").orEmpty()
	val llm = health?.objectValue("llm")
	val reported = llm?.arrayValue("models")?.mapNotNull { (it as? JsonPrimitive)?.content }.orEmpty()
	val models = (listOf(defaultModel) + reported).filter(String::isNotBlank).distinct()
	val modelContext = defaultModel.takeIf(String::isNotBlank)?.let { llm?.objectValue("modelContexts")?.int(it) }
	val configuredContext = settings?.objectValue("userPreferences")?.int("contextSize")?.takeIf { it > 0 }
	val effectiveContext = listOfNotNull(modelContext, configuredContext).minOrNull()
	return ChatSettingsState(models, defaultModel, effectiveContext)
}

internal fun formatChatContext(
	used: Long?,
	window: Int?,
): String =
	when {
		used == null -> "Reported after Clara's next reply"
		window != null && window > 0 -> "${"%,d".format(Locale.ROOT, used)} of ${"%,d".format(Locale.ROOT, window)} tokens"
		else -> "${"%,d".format(Locale.ROOT, used)} tokens used"
	}

@Composable
private fun AgentChoiceRow(
	name: String,
	id: String?,
	onClick: () -> Unit,
) {
	Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 14.dp)) {
		Text(name, modifier = Modifier.weight(1f))
		id?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
	}
}

@Composable
private fun ChatMessageRow(
	repository: ClaraRepository,
	message: ChatMsg,
	imageActions: ChatAttachmentUiActions,
	audioPlayer: VoiceNotePlayer,
	reaction: String?,
	editable: Boolean,
	showDelivery: Boolean,
	connected: Boolean,
	replying: Boolean,
	onEdit: () -> Unit,
	onReact: (messageId: Int, type: String) -> Unit,
	onRetryDelivery: () -> Unit,
) {
	val user = message.role == "user"
	Row(
		Modifier.fillMaxWidth()
			.semantics { contentDescription = "Chat message: ${if (user) "You" else "Clara"}" }
			.padding(horizontal = 12.dp, vertical = 3.dp),
		horizontalArrangement = if (user) Arrangement.End else Arrangement.Start,
	) {
		Surface(
			shape = RoundedCornerShape(8.dp),
			color = if (user) MaterialTheme.colorScheme.primaryContainer else Color.Transparent,
			modifier = Modifier.widthIn(max = 560.dp),
		) {
			Column(
				Modifier.padding(horizontal = if (user) 12.dp else 4.dp, vertical = 8.dp),
				verticalArrangement = Arrangement.spacedBy(8.dp),
			) {
				if (editable) {
					Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
						IconButton(onClick = onEdit) {
							Icon(Icons.Outlined.Edit, contentDescription = "Edit and resend")
						}
					}
				}
				if (!user) Text("CLARA", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
				val displayParts =
					if (message.parts.any { it is ChatPart.Text }) message.parts
					else listOfNotNull(message.content.takeIf(String::isNotBlank)?.let(ChatPart::Text)) + message.parts
				displayParts.forEach { part ->
					when (part) {
						is ChatPart.Text -> if (part.text.isNotBlank()) ChatMarkdown(part.text)
						is ChatPart.ExternalContext -> ExternalContextPart(part)
						is ChatPart.Image -> ChatImagePart(repository, part, imageActions, connected)
						is ChatPart.Audio -> ChatAudioPart(repository, part, imageActions, connected, audioPlayer)
						is ChatPart.Tool -> ToolPart(part)
						is ChatPart.Thinking -> ThinkingPart(part, initiallyExpanded = message.live)
					}
				}
				if (!user && !message.live && message.id.toIntOrNull() != null) {
					val messageId = message.id.toInt()
					Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
						ReactionButton(Icons.Outlined.ThumbUpOffAlt, "Helpful", reaction == "thumbs_up") { onReact(messageId, "thumbs_up") }
						ReactionButton(Icons.Outlined.ThumbDownOffAlt, "Not helpful", reaction == "thumbs_down") { onReact(messageId, "thumbs_down") }
						ReactionButton(Icons.Outlined.FavoriteBorder, "Heart", reaction == "heart") { onReact(messageId, "heart") }
					}
				}
				if (showDelivery) DeliveryStatus(message.delivery, connected, replying, onRetryDelivery)
			}
		}
	}
}

@Composable
internal fun ExternalContextPart(part: ChatPart.ExternalContext) {
	var expanded by remember(part.source, part.capturedAt) { mutableStateOf(false) }
	val contextKind = externalContextKind(part.source)
	Column(Modifier.fillMaxWidth()) {
		Row(
			modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded }.padding(vertical = 4.dp),
			verticalAlignment = Alignment.CenterVertically,
		) {
			Text(
				"${contextKind.label} · ${part.label}",
				modifier = Modifier.weight(1f),
				style = MaterialTheme.typography.labelMedium,
				color = MaterialTheme.colorScheme.onSurfaceVariant,
			)
			Icon(
				if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
				contentDescription = if (expanded) "Collapse ${contextKind.description}" else "Expand ${contextKind.description}",
				tint = MaterialTheme.colorScheme.onSurfaceVariant,
			)
		}
		if (expanded) {
			part.packageName?.let {
				Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			part.uri?.let {
				Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			listOfNotNull(part.mimeType, part.sizeBytes?.let(::formatAttachmentBytes)).takeIf(List<String>::isNotEmpty)?.let {
				Text(it.joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
			}
			Text(
				part.text.ifEmpty { "No readable context was provided." },
				style = MaterialTheme.typography.bodySmall,
				fontFamily = FontFamily.Monospace,
			)
		}
	}
}

internal data class AttachmentSelection(
	val uris: List<Uri>,
	val omittedCount: Int,
)

internal fun attachmentSelection(uris: List<Uri>): AttachmentSelection {
	val unique = uris.distinct()
	return AttachmentSelection(unique.take(MAX_ATTACHMENTS_PER_SELECTION), (unique.size - MAX_ATTACHMENTS_PER_SELECTION).coerceAtLeast(0))
}

internal fun attachmentSelectionMessage(
	omittedCount: Int,
	failureCount: Int,
): String? =
	buildList {
		if (omittedCount > 0) add("Select up to $MAX_ATTACHMENTS_PER_SELECTION files at a time.")
		if (failureCount > 0) {
			add("Couldn’t prepare $failureCount selected file${if (failureCount == 1) "" else "s"}. The other items are still available.")
		}
	}.takeIf(List<String>::isNotEmpty)?.joinToString(" ")

private data class ExternalContextKind(
	val label: String,
	val description: String,
)

private fun externalContextKind(source: String): ExternalContextKind =
	when (source) {
		"android_assist" -> ExternalContextKind("Screen context", "screen context")
		"android_process_text" -> ExternalContextKind("Selected text", "selected text")
		"android_share" -> ExternalContextKind("Attachment", "attachment")
		"android_screen_recording" -> ExternalContextKind("Attachment", "attachment")
		"android_voice_note" -> ExternalContextKind("Voice note", "voice note")
		"android_meeting_recording" -> ExternalContextKind("Attachment", "attachment")
		"android_ocr" -> ExternalContextKind("Scanned text", "scanned text")
		"android_qr" -> ExternalContextKind("QR code", "QR code content")
		else -> ExternalContextKind("Context", "context")
	}

private fun formatAttachmentBytes(bytes: Long): String =
	when {
		bytes < 1_024 -> "$bytes B"
		bytes < 1_024 * 1_024 -> "%.1f KiB".format(Locale.ROOT, bytes / 1_024.0)
		else -> "%.1f MiB".format(Locale.ROOT, bytes / (1_024.0 * 1_024.0))
	}

@Composable
private fun DeliveryStatus(
	delivery: ChatDelivery?,
	connected: Boolean,
	replying: Boolean,
	onRetry: () -> Unit,
) {
	Row(
		horizontalArrangement = Arrangement.spacedBy(6.dp),
		verticalAlignment = Alignment.CenterVertically,
	) {
		when (delivery) {
			ChatDelivery.SENDING -> {
				CircularProgressIndicator(Modifier.size(10.dp), strokeWidth = 1.5.dp)
				Text(
					if (connected) "Sending…" else "Waiting for connection",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
			ChatDelivery.DELIVERED ->
				Text(
					if (replying) "Delivered · Clara is replying…" else "Delivered",
					style = MaterialTheme.typography.labelSmall,
					color = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			ChatDelivery.FAILED -> {
				Text("Couldn’t send", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
				TextButton(onClick = onRetry) { Text("Retry") }
			}
			null -> Unit
		}
	}
}

@Composable
internal fun ThinkingPart(
	part: ChatPart.Thinking,
	initiallyExpanded: Boolean,
) {
	var expanded by remember(part.text) { mutableStateOf(initiallyExpanded) }
	Surface(
		shape = MaterialTheme.shapes.small,
		color = MaterialTheme.colorScheme.surfaceVariant,
		modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded },
	) {
		Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
			Text(if (expanded) "Thinking · Hide" else "Thinking · Show", style = MaterialTheme.typography.labelMedium)
			if (expanded) {
				Text(part.text, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
			}
		}
	}
}

@Composable
internal fun ChatImagePart(
	repository: ClaraRepository,
	part: ChatPart.Image,
	actions: ChatAttachmentUiActions,
	connected: Boolean,
) {
	var preview by remember(part.assetId) { mutableStateOf<ImageBitmap?>(null) }
	var download by remember(part.assetId) { mutableStateOf<DownloadedFile?>(null) }
	var loading by remember(part.assetId) { mutableStateOf(true) }
	LaunchedEffect(part.assetId, connected) {
		if (preview != null) return@LaunchedEffect
		if (!connected) {
			loading = false
			return@LaunchedEffect
		}
		loading = true
		val result = withContext(Dispatchers.IO) { repository.download(RemoteFile(RemoteFileSource.ASSET, part.assetId)) }
		result.exceptionOrNull()?.let { Log.w("ChatImagePreview", "Image download failed", it) }
		val loaded = result.getOrNull()
		download = loaded
		preview = loaded?.let { runCatching { actions.decodePreview(it) }.getOrNull() }
		loading = false
	}
	QuietCard {
		Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
			val bitmap = preview
			if (bitmap != null) {
				Image(
					bitmap = bitmap,
					contentDescription = part.alt ?: part.filename,
					contentScale = ContentScale.Fit,
					modifier = Modifier.fillMaxWidth().heightIn(max = 280.dp).clickable { download?.let(actions::open) },
				)
			} else if (loading) {
				CircularProgressIndicator()
			}
			Text("Image · ${part.filename}", style = MaterialTheme.typography.labelMedium)
		}
	}
}

private const val MAX_ATTACHMENTS_PER_SELECTION = 16
private const val MAX_SCANNED_DOCUMENT_PAGES = 16

internal fun chatWriteFailureMessage(
	failure: ChatWriteFailure?,
	item: String,
): String =
	when (failure) {
		ChatWriteFailure.DATABASE_BUSY -> "Clara is updating local chat history. Your $item is still here; try again in a moment."
		ChatWriteFailure.STORAGE_FULL -> "This phone is out of storage, so Clara couldn’t save your $item."
		ChatWriteFailure.DISK_IO -> "Android couldn’t write Clara’s local data. Your $item is still here; try again."
		ChatWriteFailure.REJECTED, ChatWriteFailure.UNKNOWN, null -> "Couldn’t save your $item locally. Try again."
	}

private fun textReviewDraftKey(id: String): String = "chat-text-review:$id"

internal const val TEXT_REVIEW_ACTIVE_DRAFT_KEY = "chat-text-review:active"
internal const val TEXT_REVIEW_CLEANUP_DRAFT_KEY = "chat-text-review:cleanup"

private tailrec fun Context.findActivity(): Activity? =
	when (this) {
		is Activity -> this
		is ContextWrapper -> baseContext.findActivity()
		else -> null
	}

private fun documentScannerError(error: Throwable): String =
	when {
		error is MlKitException && error.errorCode == MlKitException.UNSUPPORTED ->
			"Document scanning is not supported by this device. You can still choose photos or files."
		error is MlKitException && error.errorCode == MlKitException.UNAVAILABLE ->
			"The document scanner is still becoming available. Check Google Play services and try again."
		else -> "The document scanner could not start: ${error.message ?: "unknown error"}"
	}

@Composable
internal fun ToolPart(part: ChatPart.Tool) {
	var expanded by remember { mutableStateOf(false) }
	val detailLabel = if (part.result) "result" else "arguments"
	Surface(
		shape = MaterialTheme.shapes.small,
		color = MaterialTheme.colorScheme.surfaceVariant,
		modifier = Modifier.fillMaxWidth(),
	) {
		Column {
			Row(
				modifier =
					Modifier.fillMaxWidth().clickable { expanded = !expanded }.padding(
						horizontal = 10.dp,
						vertical = 8.dp,
					),
				verticalAlignment = Alignment.CenterVertically,
			) {
				Text(
					(if (part.result) "Result · " else "Used · ") + part.name,
					modifier = Modifier.weight(1f),
					style = MaterialTheme.typography.labelMedium,
					color = if (part.error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
				)
				Icon(
					if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
					contentDescription = if (expanded) "Collapse ${part.name} $detailLabel" else "Expand ${part.name} $detailLabel",
					tint = MaterialTheme.colorScheme.onSurfaceVariant,
				)
			}
			if (expanded && part.detail.isNotBlank()) {
				SelectionContainer {
					Surface(
						color = MaterialTheme.colorScheme.surface,
						shape = RoundedCornerShape(6.dp),
						border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
						modifier =
							Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, bottom = 10.dp).semantics {
								contentDescription = "Code for ${part.name} $detailLabel"
							},
					) {
						Text(
							formatToolDetail(part.detail),
							modifier = Modifier.padding(12.dp),
							fontFamily = FontFamily.Monospace,
							style = MaterialTheme.typography.bodySmall,
						)
					}
				}
			}
		}
	}
}

@Composable
private fun ReactionButton(
	icon: androidx.compose.ui.graphics.vector.ImageVector,
	label: String,
	selected: Boolean,
	onClick: () -> Unit,
) {
	IconToggleButton(checked = selected, onCheckedChange = { onClick() }) {
		Icon(
			icon,
			contentDescription = label,
			tint = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
		)
	}
}

internal fun parseSessionReactions(value: JsonElement?): Map<Int, String> =
	(value as? JsonObject)
		?.mapNotNull { (messageId, rawType) ->
			val id = messageId.toIntOrNull() ?: return@mapNotNull null
			val type = (rawType as? JsonPrimitive)?.content
			if (type in setOf("heart", "thumbs_up", "thumbs_down")) id to type!! else null
		}
		?.toMap()
		.orEmpty()

internal fun isComposerBlocked(chatStartPending: Boolean): Boolean = chatStartPending
