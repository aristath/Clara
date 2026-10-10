package clara.app.ui.assistant

import android.app.assist.AssistContent
import android.app.assist.AssistStructure
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.service.voice.VoiceInteractionSession
import android.view.View
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.MicOff
import androidx.compose.material3.Button
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.SavedStateRegistry
import androidx.savedstate.SavedStateRegistryController
import androidx.savedstate.SavedStateRegistryOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import clara.app.system.chat.ChatDelivery
import clara.app.system.chat.ChatController
import clara.app.system.chat.ChatModel
import clara.app.system.chat.ChatMsg
import clara.app.system.chat.ChatPart
import clara.app.system.service.ConnectionSnapshot
import clara.app.system.service.DataSyncService
import clara.app.ui.MainActivity
import clara.app.ui.components.ChatMarkdown
import clara.app.ui.components.colour
import clara.app.ui.components.routePresentation
import clara.app.ui.design.ClaraPalettePreference
import clara.app.ui.design.ClaraTheme
import clara.app.ui.screens.ExternalContextPart
import clara.app.ui.screens.ThinkingPart
import clara.app.ui.screens.ToolPart
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal class ClaraVoiceInteractionSession(
	context: Context,
) : VoiceInteractionSession(context), LifecycleOwner, SavedStateRegistryOwner, ViewModelStoreOwner {
	private val lifecycleRegistry = LifecycleRegistry(this)
	private val savedStateController = SavedStateRegistryController.create(this)
	override val savedStateRegistry: SavedStateRegistry get() = savedStateController.savedStateRegistry
	override val viewModelStore = ViewModelStore()
	private val main = Handler(Looper.getMainLooper())
	private val storageScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
	private val paired = DataSyncService.hasPairing(context)
	private val chat = if (paired) ChatModel(context) else null
	private val draftStore = AssistantSessionDraftStore(context)
	private val restoredDraft = draftStore.load()
	private var revision by mutableIntStateOf(0)
	private var query by mutableStateOf(restoredDraft.query)
	private var assistContext by mutableStateOf(restoredDraft.context)
	private var conversationStarted by mutableStateOf(restoredDraft.conversationStarted)
	private var handingOffToApp = false
	private var discardDraft = false
	private var error by mutableStateOf<String?>(null)
	private var voiceState by mutableStateOf(AssistantVoiceState())
	private var messages by mutableStateOf<List<ChatMsg>>(emptyList())
	private val voiceKnownAssistantIds = mutableSetOf<String>()
	private val voice =
		AssistantVoiceConversation(
			input = AssistantSpeechController(context),
			output = AssistantSpeechOutput(context),
			onTranscript = { updateQuery(it) },
			onSubmit = ::submitVoiceTranscript,
			onState = { voiceState = it },
		)

	init {
		storageScope.launch {
			if (conversationStarted) {
				val restoredSessionId = restoredDraft.sessionId
				if (restoredSessionId != null && chat?.setActiveSession(restoredSessionId) == false) {
					withContext(Dispatchers.Main) { error = "Clara couldn’t restore this assistant chat locally. Free storage and try again." }
				}
			}
			refreshMessages()
		}
	}

	private val detachChat = chat?.attach()
	private val detachChanges =
		chat?.onChange {
			storageScope.launch {
				refreshMessages()
				withContext(Dispatchers.Main) {
					revision += 1
					maybeSpeakVoiceResponse()
					if (conversationStarted && !discardDraft) persistAssistantDraft()
				}
			}
		}

	private suspend fun refreshMessages() {
		val loaded = chat?.messages().orEmpty()
		withContext(Dispatchers.Main) { messages = loaded }
	}

	override val lifecycle: Lifecycle get() = lifecycleRegistry

	override fun onCreate() {
		super.onCreate()
		savedStateController.performAttach()
		savedStateController.performRestore(null)
		lifecycleRegistry.currentState = Lifecycle.State.CREATED
	}

	override fun onCreateContentView(): View =
		ComposeView(context).apply {
			setViewTreeLifecycleOwner(this@ClaraVoiceInteractionSession)
			setViewTreeSavedStateRegistryOwner(this@ClaraVoiceInteractionSession)
			setViewTreeViewModelStoreOwner(this@ClaraVoiceInteractionSession)
			setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
			setContent {
				ClaraTheme(ClaraPalettePreference.load(context)) {
					val connection by DataSyncService.connectionState.collectAsState()
					val ignoredRevision = revision
					AssistantSessionScreen(
						paired = paired,
						connection = connection,
						messages = if (ignoredRevision >= 0 && conversationStarted) messages else emptyList(),
						assistContext = assistContext.takeUnless { conversationStarted },
						query = query,
						voiceState = voiceState,
						error = error,
						conversationStarted = conversationStarted,
						onQueryChange = ::updateQuery,
						onVoiceAction = { voice.act(query) },
						onStopVoice = voice::stop,
						onSend = ::send,
						onOpenApp = ::openFullApp,
						onClose = ::dismiss,
					)
				}
			}
		}

	override fun onPrepareShow(args: Bundle?, showFlags: Int) {
		if (discardDraft) {
			discardDraft = false
			handingOffToApp = false
			query = ""
			assistContext = null
			conversationStarted = false
			error = null
			draftStore.clear()
		}
		super.onPrepareShow(args, showFlags)
	}

	override fun onShow(args: Bundle?, showFlags: Int) {
		super.onShow(args, showFlags)
		lifecycleRegistry.currentState = Lifecycle.State.RESUMED
		if (paired) DataSyncService.start(context)
	}

	override fun onHide() {
		if (discardDraft) draftStore.clear() else persistAssistantDraft()
		voice.destroy()
		lifecycleRegistry.currentState = Lifecycle.State.CREATED
		if (paired && !handingOffToApp) {
			DataSyncService.stopLive(context)
		}
		super.onHide()
	}

	@Suppress("OVERRIDE_DEPRECATION")
	override fun onHandleAssist(
		data: Bundle?,
		structure: AssistStructure?,
		content: AssistContent?,
	) {
		if (!conversationStarted) {
			updateAssistContext(AssistContextExtractor.extract(context, structure, content))
		}
	}

	override fun onHandleAssist(state: AssistState) {
		if (state.isFocused && !conversationStarted) {
			updateAssistContext(AssistContextExtractor.extract(context, state.assistStructure, state.assistContent))
		}
	}

	override fun onAssistStructureFailure(failure: Throwable?) {
		error = "Screen context was unavailable. You can still ask Clara directly."
	}

	override fun onDestroy() {
		if (discardDraft) draftStore.clear() else persistAssistantDraft()
		voice.destroy()
		detachChanges?.invoke()
		detachChat?.invoke()
		storageScope.launch {
			chat?.close()
			draftStore.close()
			storageScope.cancel()
		}
		viewModelStore.clear()
		lifecycleRegistry.currentState = Lifecycle.State.DESTROYED
		super.onDestroy()
	}

	override fun onBackPressed() {
		if (!draftStore.clear()) {
			error = ASSISTANT_DRAFT_ERROR
			return
		}
		discardDraft = true
		super.onBackPressed()
	}

	private fun send() {
		val prompt = query.trim()
		if (prompt.isEmpty()) return
		if (voiceState.enabled) {
			markVoiceReplyBoundary()
			voice.waitForAssistant()
		}
		storageScope.launch {
			if (!sendPrompt(prompt) && voiceState.enabled) withContext(Dispatchers.Main) { voice.submissionFailed() }
		}
	}

	private fun submitVoiceTranscript(prompt: String): Boolean {
		if (!updateQuery(prompt)) return false
		markVoiceReplyBoundary()
		storageScope.launch { sendPrompt(prompt) }
		return true
	}

	private suspend fun sendPrompt(prompt: String): Boolean {
		val model = chat
		if (model == null) {
			withContext(Dispatchers.Main) { error = "Pair this phone with Clara before sending a request." }
			return false
		}
		if (!conversationStarted && !model.newChat()) {
			withContext(Dispatchers.Main) { error = "Clara couldn’t save the new chat locally. Free storage and try again." }
			return false
		}
		val sentDraft =
			AssistantSessionDraft(
				conversationStarted = true,
				sessionId = model.activeSessionId,
			)
		val sent =
			model.send(
				text = prompt,
				externalContexts = if (conversationStarted) emptyList() else listOfNotNull(assistContext),
				relatedDraftUpdates = mapOf(ASSISTANT_SESSION_DRAFT_KEY to encodeAssistantSessionDraft(sentDraft)),
			)
		withContext(Dispatchers.Main) {
			if (sent) {
				conversationStarted = true
				query = ""
				assistContext = null
				error = null
			} else {
				error = "Clara couldn’t queue this request. Try again."
			}
		}
		return sent
	}

	private fun markVoiceReplyBoundary() {
		voiceKnownAssistantIds.clear()
		messages.filter { it.role == "assistant" }.mapTo(voiceKnownAssistantIds, ChatMsg::id)
	}

	private fun maybeSpeakVoiceResponse() {
		if (voiceState.phase != AssistantVoicePhase.WAITING) return
		val response =
			messages
				?.lastOrNull { message ->
					message.role == "assistant" &&
						!message.live &&
						message.id !in voiceKnownAssistantIds &&
						assistantVoiceText(message).isNotBlank()
				}
				?: return
		voiceKnownAssistantIds += response.id
		voice.assistantResponse(assistantVoiceText(response))
	}

	private fun openFullApp() {
		val currentDraft =
			AssistantSessionDraft(
				query = query,
				context = assistContext.takeUnless { conversationStarted },
				conversationStarted = conversationStarted,
				sessionId = chat?.activeSessionId ?: restoredDraft.sessionId,
			)
		storageScope.launch {
		if (chat != null) {
			if (!prepareAssistantHandoff(chat, currentDraft)) {
				withContext(Dispatchers.Main) { error = "Clara couldn’t retain this draft for the full app. Free storage and try again." }
				return@launch
			}
		} else if (!draftStore.clear()) {
			error = ASSISTANT_DRAFT_ERROR
			return@launch
		}
		withContext(Dispatchers.Main) {
		val intent =
			Intent(context, MainActivity::class.java)
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
				.putExtra(MainActivity.EXTRA_DESTINATION, "CHAT")
		chat?.activeSessionId?.let { intent.putExtra(clara.app.system.notifications.ClaraNotifications.EXTRA_ENTITY_ID, it) }
		handingOffToApp = true
		discardDraft = true
		runCatching { startAssistantActivity(intent) }
			.onSuccess { hide() }
			.onFailure {
				handingOffToApp = false
				discardDraft = false
				persistAssistantDraft()
				error = "Clara couldn’t open the full app. Try again."
			}
		}
		}
	}

	private fun updateQuery(value: String): Boolean {
		val next = currentDraft().copy(query = value)
		if (!draftStore.save(next)) {
			error = ASSISTANT_DRAFT_ERROR
			return false
		}
		query = value
		error = null
		return true
	}

	private fun updateAssistContext(value: ChatPart.ExternalContext?) {
		val next = currentDraft().copy(context = value)
		if (draftStore.save(next)) {
			assistContext = value
		} else {
			error = ASSISTANT_DRAFT_ERROR
		}
	}

	private fun currentDraft(): AssistantSessionDraft =
		AssistantSessionDraft(
			query = query,
			context = assistContext.takeUnless { conversationStarted },
			conversationStarted = conversationStarted,
			sessionId = chat?.activeSessionId.takeIf { conversationStarted },
		)

	private fun persistAssistantDraft(): Boolean =
		draftStore.save(currentDraft()).also { saved ->
			if (!saved) error = ASSISTANT_DRAFT_ERROR
		}

	private fun dismiss() {
		if (!draftStore.clear()) {
			error = ASSISTANT_DRAFT_ERROR
			return
		}
		discardDraft = true
		hide()
	}

	private companion object {
		const val ASSISTANT_DRAFT_ERROR = "Couldn’t save this assistant draft locally. Free storage and try again."
	}
}

/** Moves an overlay interaction into the exact full-app chat without dropping unsent state. */
internal suspend fun prepareAssistantHandoff(
	chat: ChatController,
	draft: AssistantSessionDraft,
): Boolean {
	val previousSessionId = chat.activeSessionId
	val selected =
		if (draft.conversationStarted) {
			if (draft.sessionId != null) chat.setActiveSession(draft.sessionId) else true
	} else {
		chat.newChat()
	}
	if (!selected) return false
	val contexts =
		if (!draft.conversationStarted && draft.context != null) {
			(chat.draftExternalContexts() + draft.context).distinctBy { context ->
				listOf(context.source, context.packageName, context.uri, context.text, context.capturedAt.toString())
			}
		} else {
			chat.draftExternalContexts()
		}
	val saved = chat.updateComposerDraft(
		text = draft.query.takeIf(String::isNotEmpty) ?: chat.draft(),
		images = chat.draftImages(),
		skillId = chat.selectedSkillId(),
		externalContexts = contexts,
		relatedDraftUpdates = mapOf(ASSISTANT_SESSION_DRAFT_KEY to null),
	)
	if (!saved) chat.setActiveSession(previousSessionId)
	return saved
}

@Composable
internal fun AssistantSessionScreen(
	paired: Boolean,
	connection: ConnectionSnapshot,
	messages: List<ChatMsg>,
	assistContext: ChatPart.ExternalContext?,
	query: String,
	voiceState: AssistantVoiceState,
	error: String?,
	conversationStarted: Boolean,
	onQueryChange: (String) -> Unit,
	onVoiceAction: () -> Unit,
	onStopVoice: () -> Unit,
	onSend: () -> Unit,
	onOpenApp: () -> Unit,
	onClose: () -> Unit,
) {
	val focus = LocalFocusManager.current
	val keyboard = LocalSoftwareKeyboardController.current
	val route = routePresentation(connection)
	val routeColour = route.colour()
	Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
		Column(Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
			Row(verticalAlignment = Alignment.CenterVertically) {
				Canvas(Modifier.size(9.dp)) {
					drawCircle(routeColour)
				}
				Column(modifier = Modifier.weight(1f).padding(start = 8.dp), verticalArrangement = Arrangement.spacedBy(1.dp)) {
					Text("Clara", style = MaterialTheme.typography.titleMedium)
					Text(
						route.label,
						style = MaterialTheme.typography.labelSmall,
						color = MaterialTheme.colorScheme.onSurfaceVariant,
					)
				}
				if (paired) {
					IconButton(onClick = onOpenApp) {
						Icon(Icons.AutoMirrored.Outlined.OpenInNew, contentDescription = "Continue in Clara")
					}
				}
				IconButton(onClick = onClose) { Icon(Icons.Outlined.Close, contentDescription = "Close Clara") }
			}
			if (!paired) {
				Text("Pair this phone with Clara to use the assistant.")
				Button(onClick = onOpenApp) { Text("Open Clara") }
			} else {
				if (assistContext != null) ExternalContextPart(assistContext)
				LazyColumn(
					modifier = Modifier.weight(1f).fillMaxWidth(),
					verticalArrangement = Arrangement.spacedBy(8.dp),
				) {
					items(messages, key = { it.id }) { message -> AssistantMessage(message) }
				}
				error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
				if (voiceState.enabled) VoiceConversationStrip(voiceState, onStopVoice)
				Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
					TextField(
						value = query,
						onValueChange = onQueryChange,
						modifier = Modifier.weight(1f),
						placeholder = { Text("Ask Clara…") },
						maxLines = 4,
						keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(imeAction = ImeAction.Send),
						keyboardActions =
							KeyboardActions(onSend = {
								onSend()
								keyboard?.hide()
								focus.clearFocus()
							}),
						colors =
							TextFieldDefaults.colors(
								focusedContainerColor = Color.Transparent,
								unfocusedContainerColor = Color.Transparent,
								disabledContainerColor = Color.Transparent,
								errorContainerColor = Color.Transparent,
							),
					)
					IconButton(
						onClick = onVoiceAction,
						enabled = voiceState.phase !in setOf(AssistantVoicePhase.PREPARING, AssistantVoicePhase.WAITING),
					) {
						Icon(
							if (voiceState.phase == AssistantVoicePhase.LISTENING) Icons.Outlined.MicOff else Icons.Outlined.Mic,
							contentDescription = voiceActionDescription(voiceState.phase),
						)
					}
					FilledIconButton(
						onClick = {
							onSend()
							keyboard?.hide()
							focus.clearFocus()
						},
						enabled = query.isNotBlank(),
					) {
						Icon(Icons.AutoMirrored.Outlined.Send, contentDescription = "Send to Clara")
					}
				}
			}
		}
	}
}

@Composable
private fun VoiceConversationStrip(
	state: AssistantVoiceState,
	onStop: () -> Unit,
) {
	val dotColor = if (state.phase == AssistantVoicePhase.ERROR) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
	Row(
		modifier = Modifier.fillMaxWidth().padding(start = 4.dp),
		verticalAlignment = Alignment.CenterVertically,
		horizontalArrangement = Arrangement.spacedBy(8.dp),
	) {
		Canvas(Modifier.size(8.dp)) {
			drawCircle(dotColor)
		}
		Text(
			state.message.orEmpty(),
			modifier = Modifier.weight(1f),
			style = MaterialTheme.typography.labelMedium,
			color = if (state.phase == AssistantVoicePhase.ERROR) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
		)
		IconButton(onClick = onStop) { Icon(Icons.Outlined.Close, contentDescription = "Stop voice conversation") }
	}
}

internal fun voiceActionDescription(phase: AssistantVoicePhase): String =
	when (phase) {
		AssistantVoicePhase.OFF -> "Start voice conversation"
		AssistantVoicePhase.LISTENING -> "Finish speaking"
		AssistantVoicePhase.SPEAKING -> "Interrupt Clara and speak"
		AssistantVoicePhase.ERROR -> "Retry voice conversation"
		AssistantVoicePhase.PREPARING,
		AssistantVoicePhase.WAITING,
		-> "Voice conversation busy"
	}

internal fun assistantVoiceText(message: ChatMsg): String {
	val textParts = message.parts.filterIsInstance<ChatPart.Text>().map(ChatPart.Text::text).filter(String::isNotBlank)
	return if (textParts.isNotEmpty()) textParts.joinToString("\n\n") else message.content.takeIf { message.parts.isEmpty() }.orEmpty()
}

@Composable
private fun AssistantMessage(message: ChatMsg) {
	Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
		if (message.role == "user") Text("You", style = MaterialTheme.typography.labelSmall)
		if (message.live) Text("Clara is replying…", style = MaterialTheme.typography.labelSmall)
		val displayParts =
			if (message.parts.any { it is ChatPart.Text }) message.parts
			else listOfNotNull(message.content.takeIf(String::isNotBlank)?.let(ChatPart::Text)) + message.parts
		displayParts.forEach { part ->
			when (part) {
				is ChatPart.Text -> if (part.text.isNotBlank()) ChatMarkdown(part.text)
				is ChatPart.ExternalContext -> ExternalContextPart(part)
				is ChatPart.Image -> Text("Image · ${part.filename}", style = MaterialTheme.typography.labelMedium)
				is ChatPart.Audio -> Text("Audio · ${part.filename}", style = MaterialTheme.typography.labelMedium)
				is ChatPart.Video -> Text("Video · ${part.filename}", style = MaterialTheme.typography.labelMedium)
				is ChatPart.Thinking -> ThinkingPart(part, initiallyExpanded = message.live)
				is ChatPart.Tool -> ToolPart(part)
			}
		}
		if (message.role == "user") {
			val status =
				when (message.delivery) {
					ChatDelivery.SENDING -> "Sending…"
					ChatDelivery.DELIVERED -> "Delivered"
					ChatDelivery.FAILED -> "Couldn’t send"
					null -> null
				}
			status?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
		}
	}
}
