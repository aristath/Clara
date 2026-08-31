package clara.app.ui

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.provider.CalendarContract
import android.util.Base64
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.core.content.FileProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import clara.app.system.chat.ChatModel
import clara.app.system.chat.ChatPart
import clara.app.system.calendar.CalendarConfigurationResult
import clara.app.system.calendar.PhoneCalendarAccess
import clara.app.system.calendar.PhoneCalendarEvents
import clara.app.system.automation.AutomationAction
import clara.app.system.automation.AutomationActionKind
import clara.app.system.automation.AutomationAuthority
import clara.app.system.automation.AutomationRepository
import clara.app.system.automation.AutomationRule
import clara.app.system.automation.AutomationRuleDraft
import clara.app.system.automation.AutomationRunStatus
import clara.app.system.automation.AutomationScope
import clara.app.system.automation.AutomationTrigger
import clara.app.system.automation.AutomationTriggerKind
import clara.app.system.automation.PhoneAutomationEvent
import clara.app.system.automation.PhoneAutomationEventKind
import clara.app.system.data.ClaraRepository
import clara.app.system.data.ServiceClaraDataSource
import clara.app.system.files.AudioTranscriptionProfile
import clara.app.system.service.BackgroundSyncOutcome
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.service.DataSyncService
import clara.app.system.sync.MirrorDb
import clara.app.ui.files.AndroidChatAttachmentUiActions
import clara.app.ui.meeting.AndroidMeetingRecorder
import clara.app.ui.meeting.MeetingRecordingState
import clara.app.ui.screens.externalContextFromUpload
import clara.app.ui.voice.AndroidVoiceNoteRecorder
import clara.app.ui.voice.VoiceNoteState
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.time.LocalDate

/** Live release-acceptance probe; scripts/test-live-clara.sh supplies a fresh QR payload. */
class LiveClaraInstrumentedTest {
	@get:Rule
	val compose = createEmptyComposeRule()

	private val context
		get() = ApplicationProvider.getApplicationContext<android.content.Context>()

	@Test
	fun pairsAndExercisesEveryNativeSurfaceAgainstClara() = runBlocking {
		val arguments = InstrumentationRegistry.getArguments()
		val encoded = arguments.getString(ARG_PAIRING_PAYLOAD)
		assumeTrue("Run through scripts/test-live-clara.sh", !encoded.isNullOrBlank())
		val payload = String(Base64.decode(requireNotNull(encoded), Base64.DEFAULT), Charsets.UTF_8)
		val expectedUser = arguments.getString(ARG_USER_ID) ?: "user-1"
		val expectedConnectionRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		val automationOnly = arguments.getString(ARG_AUTOMATION_ONLY)?.toBooleanStrictOrNull() == true
		val expectedConnectionLabel = "Clara connected"

		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(payload), context, MainActivity::class.java)
		ActivityScenario.launch<MainActivity>(intent).use {
			compose.waitUntil(timeoutMillis = PAIRING_TIMEOUT_MS) {
				val state = DataSyncService.connectionState.value
				state.connected && state.user == expectedUser && state.route == expectedConnectionRoute
			}
			compose.waitUntil(timeoutMillis = RPC_TIMEOUT_MS) {
				compose
					.onAllNodes(hasContentDescription(expectedConnectionLabel, substring = true))
					.fetchSemanticsNodes()
					.isNotEmpty()
			}

			ClaraRepository(ServiceClaraDataSource(context)).use { repository ->
				if (automationOnly) {
					verifyAutomationLifecycle(repository)
				} else {
					assertLiveReads(repository)
					verifyPrimaryNavigation()
					verifyReversibleWrites(repository)
					verifyAutomationLifecycle(repository)
					verifyBidirectionalAndroidCalendar(repository)
					verifySecondaryNavigation()
				}
			}
			DataSyncService.setKeepLiveInBackground(context, true)
		}
		val stableAt = SystemClock.elapsedRealtime() + 2_000
		compose.waitUntil(timeoutMillis = 5_000) {
			SystemClock.elapsedRealtime() >= stableAt && DataSyncService.connectionState.value.connected
		}
		DataSyncService.setKeepLiveInBackground(context, false)
		DataSyncService.stopLive(context)
		compose.waitUntil(timeoutMillis = 5_000) { DataSyncService.INSTANCE == null }
		if (!automationOnly) verifyBoundedBackgroundCatchUp()
	}

	private fun verifyBoundedBackgroundCatchUp() {
		ClaraBackgroundSync.cancel(context)
		val suffix = System.currentTimeMillis().toString(36)
		val title = "Android background todo $suffix"
		val createKey = "android-background-create-$suffix"
		val deleteKey = "android-background-delete-$suffix"
		var todoId: Int? = null
		try {
			MirrorDb(context).use { db ->
				assertTrue(
					db.enqueueOutbox(
						"todo.create",
						buildJsonObject { put("title", title); put("priority", "low") },
						createKey,
					),
				)
			}
			assertEquals(BackgroundSyncOutcome.SYNCED, runBlocking { ClaraBackgroundSync.runNow(context) })
			MirrorDb(context).use { db ->
				assertTrue(db.pendingOutbox().none { it.idemKey == createKey })
				todoId =
					db.rows("todos").values
						.mapNotNull { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
						.firstOrNull { it.text("title") == title }
						?.text("id")
						?.toIntOrNull()
			}
			assertNotNull("Background catch-up did not mirror its acknowledged write", todoId)
		} finally {
			val id = todoId
			if (id != null) {
				MirrorDb(context).use { db ->
					db.enqueueOutbox("todo.delete", buildJsonObject { put("id", id) }, deleteKey)
				}
				assertEquals(BackgroundSyncOutcome.SYNCED, runBlocking { ClaraBackgroundSync.runNow(context) })
			}
		}
	}

	private suspend fun verifyAutomationLifecycle(repository: ClaraRepository) {
		val arguments = InstrumentationRegistry.getArguments()
		val ruleId = requireNotNull(arguments.getString(ARG_AUTOMATION_RULE_ID)).lowercase()
		val eventId = requireNotNull(arguments.getString(ARG_AUTOMATION_EVENT_ID)).lowercase()
		require(LOWERCASE_UUID.matches(ruleId) && LOWERCASE_UUID.matches(eventId))
		val name = "Android Clara automation ${ruleId.take(8)}"
		val automations = AutomationRepository(repository, newId = { ruleId })
		val draft =
			AutomationRuleDraft(
				name = name,
				enabled = true,
				scope = AutomationScope.DEVICE,
				trigger =
					AutomationTrigger(
						AutomationTriggerKind.CONNECTIVITY,
						buildJsonObject {
							put("kind", "connectivity")
							put("state", "online")
							put("networkTypes", buildJsonArray { add(JsonPrimitive("wifi")) })
						},
					),
				action = AutomationAction(AutomationActionKind.RECORD, buildJsonObject { put("kind", "record") }),
				authority = AutomationAuthority.OBSERVATION,
				cooldownMs = 0,
				retentionDays = 1,
			)

		assertEquals(ruleId, automations.create(draft).getOrThrow())
		var rule = awaitAutomationRule(automations, ruleId, revision = 1, archived = false)
		automations.update(rule, draft.copy(name = "$name updated")).getOrThrow()
		rule = awaitAutomationRule(automations, ruleId, revision = 2, archived = false)
		automations.archive(rule).getOrThrow()
		rule = awaitAutomationRule(automations, ruleId, revision = 3, archived = true)
		automations.restore(rule).getOrThrow()
		rule = awaitAutomationRule(automations, ruleId, revision = 4, archived = false)

		val now = System.currentTimeMillis()
		MirrorDb(context).use { db ->
			assertTrue(
				db.enqueueAutomationEvent(
					PhoneAutomationEvent(
						id = eventId,
						kind = PhoneAutomationEventKind.CONNECTIVITY,
						occurredAt = now,
						observedAt = now,
						payload = buildJsonObject { put("state", "online"); put("networkType", "wifi") },
						retentionDays = 1,
					),
					now = now,
				),
			)
			assertEquals(1, db.flushAutomationEventBatches(now + 1))
		}
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			runBlocking { automations.snapshot() }.runs.any { state ->
				state.run.ruleId == ruleId && state.run.triggerEventId.endsWith(":$eventId") &&
					state.run.status == AutomationRunStatus.OBSERVED && state.run.terminal
			}
		}
		automations.archive(rule).getOrThrow()
		awaitAutomationRule(automations, ruleId, revision = 5, archived = true)
	}

	private suspend fun awaitAutomationRule(
		automations: AutomationRepository,
		id: String,
		revision: Long,
		archived: Boolean,
	): AutomationRule {
		val deadline = SystemClock.elapsedRealtime() + WRITE_TIMEOUT_MS
		var snapshot = automations.snapshot()
		while (SystemClock.elapsedRealtime() < deadline) {
			snapshot = automations.snapshot()
			val ready = snapshot.rules.any { state ->
				state.rule.id == id && state.rule.revision == revision && state.rule.archived == archived && state.changes.isEmpty()
			}
			if (ready) return checkNotNull(snapshot.rules.singleOrNull { it.rule.id == id }).rule
			SystemClock.sleep(100)
		}
		error(
			"Automation rule $id did not reach revision=$revision archived=$archived; " +
				"rules=${snapshot.rules} unattached=${snapshot.unattachedChanges} connection=${DataSyncService.connectionState.value}",
		)
	}

	private fun assertLiveReads(repository: ClaraRepository) = runBlocking {
		val calls =
			listOf(
				"profile.get" to emptyParams(),
				"identity.get" to emptyParams(),
				"identity.versions" to buildJsonObject { put("target", "soul") },
				"identity.versions" to buildJsonObject { put("target", "user") },
				"settings.get" to emptyParams(),
				"agents.list" to emptyParams(),
				"skills.list" to emptyParams(),
				"files.list" to buildJsonObject { put("path", "") },
				"assets.list" to buildJsonObject { put("limit", 20) },
				"memory.stats" to emptyParams(),
				"memory.list" to buildJsonObject { put("limit", 5); put("offset", 0) },
				"diagnostics.get" to emptyParams(),
				"tools.list" to emptyParams(),
				"connect.status" to emptyParams(),
				"connect.devices" to emptyParams(),
				"health.get" to emptyParams(),
				"telegram.status" to emptyParams(),
				"activity.list" to buildJsonObject { put("limit", 5) },
			)
		for ((method, params) in calls) {
			val result = repository.read(method, params)
			assertTrue("Live RPC failed: $method (${result.exceptionOrNull()?.message})", result.isSuccess)
			assertFalse("Live RPC returned null: $method", result.getOrNull() is JsonNull)
		}
	}

	private fun verifyPrimaryNavigation() {
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithTag("navigation-drawer").performScrollToNode(hasContentDescription("Navigate to Calendar"))
		compose.onNodeWithContentDescription("Navigate to Calendar").performClick()
		compose.onNodeWithText("Agenda").assertExists()
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithTag("navigation-drawer").performScrollToNode(hasContentDescription("Navigate to Todos"))
		compose.onNodeWithContentDescription("Navigate to Todos").performClick()
		compose.onNodeWithText("Open").assertExists()
		compose.onNodeWithContentDescription("Open navigation menu").performClick()
		compose.onNodeWithTag("navigation-drawer").performScrollToNode(hasContentDescription("Navigate to Chat"))
		compose.onNodeWithContentDescription("Navigate to Chat").performClick()
		compose.onNodeWithText("Message Clara…").assertExists()
	}

	private fun verifySecondaryNavigation() {
		val destinations =
			listOf(
				"Profile" to "Account",
				"Settings" to "Model and services",
				"Connect" to "Clara Pipe is running",
				"Diagnostics" to "Runtime",
			)
		for (destination in destinations) {
			compose.onNodeWithContentDescription("Open navigation menu").performClick()
			compose.onNodeWithTag("navigation-drawer").performScrollToNode(hasContentDescription("Navigate to ${destination.first}"))
			compose.onNodeWithContentDescription("Navigate to ${destination.first}").performClick()
			compose.waitUntil(
					timeoutMillis = RPC_TIMEOUT_MS,
					conditionDescription = "${destination.first} screen to show ${destination.second}",
				) {
				compose
					.onAllNodes(
						androidx.compose.ui.test.hasText(destination.second, substring = destination.first == "Overview"),
					)
					.fetchSemanticsNodes()
					.isNotEmpty()
			}
		}
	}

	private suspend fun verifyReversibleWrites(repository: ClaraRepository) {
		val suffix = System.currentTimeMillis().toString(36)
		val todoTitle = "Android E2E todo $suffix"
		val eventTitle = "Android E2E event $suffix"
		val sessionName = "Android E2E chat $suffix"
		var todoId: Int? = null
		var eventId: Int? = null
		var sessionId: String? = null
		var chat: ChatModel? = null
		var detachChat: (() -> Unit)? = null
		var chatCompleted = false
		var sharedPath: String? = null
		var voicePath: String? = null
		var meetingPath: String? = null
		val voiceRecorder = AndroidVoiceNoteRecorder(context)
		val meetingRecorder = AndroidMeetingRecorder(context)
		try {
			assertTrue(repository.mutate("todo.create", buildJsonObject { put("title", todoTitle); put("priority", "low") }).isSuccess)
			val todo = awaitRow(repository, "todos") { it.text("title") == todoTitle }
			todoId = todo.text("id")?.toIntOrNull()
			assertNotNull("Created todo has no id", todoId)

			val tomorrow = LocalDate.now().plusDays(1)
			assertTrue(
				repository
					.mutate(
						"event.create",
						buildJsonObject {
							put("title", eventTitle)
							put("allDay", true)
							put("duration", "PT0S")
							put("at", buildJsonObject { put("year", tomorrow.year); put("month", tomorrow.monthValue); put("day", tomorrow.dayOfMonth); put("timeZone", "UTC") })
						},
					)
					.isSuccess,
			)
			val event = awaitRow(repository, "events") { it.text("title") == eventTitle }
			eventId = event.text("id")?.toIntOrNull()
			assertNotNull("Created event has no id", eventId)

			assertTrue(repository.mutate("session.create", buildJsonObject { put("name", sessionName) }).isSuccess)
			val session = awaitRow(repository, "sessions") { it.text("name") == sessionName }
			sessionId = session.text("id")
			assertNotNull("Created chat has no id", sessionId)

			val createdSessionId = checkNotNull(sessionId)
			val liveChat = ChatModel(context)
			chat = liveChat
			detachChat = liveChat.attach()
			liveChat.setActiveSession(createdSessionId)
			val sharedFile =
				File(context.cacheDir, "clara-downloads/shared-live-$suffix.txt").apply {
					parentFile!!.mkdirs()
					writeText("Android share transport acceptance $suffix")
				}
			val sharedUri = FileProvider.getUriForFile(context, "${context.packageName}.files", sharedFile)
			val sharedActions = AndroidChatAttachmentUiActions(context)
			val staged = runBlocking { sharedActions.stageAttachment(sharedUri, "text/plain") }
			sharedPath = staged.path
			val upload = runBlocking { repository.upload(staged).getOrThrow() }
			val sharedContext = checkNotNull(externalContextFromUpload(staged, upload.result))
			runBlocking { sharedActions.discardUpload(staged.uploadId) }
			assertTrue(
				liveChat.send(
					"Reply briefly to confirm this Android live test. Do not call tools.",
					externalContexts = listOf(sharedContext),
				),
			)
			compose.waitUntil(timeoutMillis = CHAT_TIMEOUT_MS) {
				runBlocking { liveChat.messages() }.any { message -> message.role == "assistant" && message.content.isNotBlank() }
			}
			compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
				runBlocking { liveChat.messages() }.count { message -> message.id.toLongOrNull() != null } >= 2
			}
			val mirroredShare =
				liveChat.messages().firstOrNull { message ->
					message.role == "user" &&
						message.parts.filterIsInstance<ChatPart.ExternalContext>().any { it.uri == "@/${staged.path}" }
				}
			assertNotNull("Shared file context did not cross the production Pipe", mirroredShare)

			val instrumentation = InstrumentationRegistry.getInstrumentation()
			instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
			instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
			voiceRecorder.discard()
			compose.waitUntil(timeoutMillis = 5_000) { voiceRecorder.state.value is VoiceNoteState.Idle }
			voiceRecorder.start()
			compose.waitUntil(timeoutMillis = 10_000) { voiceRecorder.state.value is VoiceNoteState.Recording }
			SystemClock.sleep(1_500)
			voiceRecorder.finish()
			compose.waitUntil(timeoutMillis = 10_000) { voiceRecorder.state.value is VoiceNoteState.Ready }
			val voiceNote = (voiceRecorder.state.value as VoiceNoteState.Ready).note
			val voiceStaged = runBlocking { sharedActions.stageVoiceNote(voiceRecorder.contentUri(voiceNote)) }
			voicePath = voiceStaged.path
			val voiceUpload = runBlocking { repository.upload(voiceStaged).getOrThrow() }
			val voiceStatus = voiceUpload.result.text("transcriptionStatus")
			assertTrue(
				"Voice-note transcription did not complete through Clara: $voiceStatus",
				voiceStatus == "complete" || voiceStatus == "no_speech",
			)
			assertEquals("whisper-small-multilingual", voiceUpload.result.text("transcriptionModel"))
			assertTrue((voiceUpload.result.text("durationMs")?.toLongOrNull() ?: 0L) >= 1_000L)
			val voiceContext = checkNotNull(externalContextFromUpload(voiceStaged, voiceUpload.result))
			assertEquals("android_voice_note", voiceContext.source)
			assertTrue(voiceContext.text.contains("Voice note audio available in Clara Files"))
			runBlocking { sharedActions.discardUpload(voiceStaged.uploadId) }
			voiceRecorder.discard()
			compose.waitUntil(timeoutMillis = 5_000) { voiceRecorder.state.value is VoiceNoteState.Idle }

			meetingRecorder.discard()
			compose.waitUntil(timeoutMillis = 5_000) { meetingRecorder.state.value is MeetingRecordingState.Idle }
			meetingRecorder.start("Android live meeting $suffix")
			compose.waitUntil(timeoutMillis = 10_000) { meetingRecorder.state.value is MeetingRecordingState.Recording }
			SystemClock.sleep(1_200)
			meetingRecorder.pause()
			compose.waitUntil(timeoutMillis = 10_000) {
				(meetingRecorder.state.value as? MeetingRecordingState.Recording)?.paused == true
			}
			val checkpointed = meetingRecorder.state.value as MeetingRecordingState.Recording
			assertTrue("Meeting pause did not durably checkpoint audio", checkpointed.savedThroughMs >= 1_000L)
			meetingRecorder.resume()
			compose.waitUntil(timeoutMillis = 10_000) {
				(meetingRecorder.state.value as? MeetingRecordingState.Recording)?.paused == false
			}
			SystemClock.sleep(1_200)
			meetingRecorder.finish()
			compose.waitUntil(timeoutMillis = 15_000) { meetingRecorder.state.value is MeetingRecordingState.Ready }
			val meeting = (meetingRecorder.state.value as MeetingRecordingState.Ready).recording
			val meetingStaged =
				runBlocking {
					sharedActions.stageMeetingRecording(
						meetingRecorder.contentUri(meeting),
						meeting.filename,
					)
				}
			assertEquals(AudioTranscriptionProfile.MEETING, meetingStaged.transcriptionProfile)
			assertEquals("android_meeting_recording", meetingStaged.chatContextSource)
			meetingPath = meetingStaged.path
			val meetingUpload = runBlocking { repository.upload(meetingStaged).getOrThrow() }
			val meetingStatus = meetingUpload.result.text("transcriptionStatus")
			assertTrue(
				"Meeting transcription did not complete through Clara: $meetingStatus",
				meetingStatus == "complete" || meetingStatus == "no_speech",
			)
			assertEquals("whisper-small-multilingual", meetingUpload.result.text("transcriptionModel"))
			assertTrue((meetingUpload.result.text("durationMs")?.toLongOrNull() ?: 0L) >= 2_000L)
			assertTrue("Meeting transcription omitted ordered segment results", meetingUpload.result["segments"] is JsonArray)
			val meetingContext = checkNotNull(externalContextFromUpload(meetingStaged, meetingUpload.result))
			assertEquals("android_meeting_recording", meetingContext.source)
			assertTrue(meetingContext.text.contains("Meeting recording available in Clara Files"))
			runBlocking { sharedActions.discardUpload(meetingStaged.uploadId) }
			meetingRecorder.discard()
			compose.waitUntil(timeoutMillis = 5_000) { meetingRecorder.state.value is MeetingRecordingState.Idle }

			val renamedSession = "$sessionName renamed"
			assertTrue(
				repository
					.mutate("session.rename", buildJsonObject { put("sessionId", createdSessionId); put("name", renamedSession) })
					.isSuccess,
			)
			awaitRow(repository, "sessions") { it.text("id") == createdSessionId && it.text("name") == renamedSession }

			assertTrue(
				repository
					.mutate("session.archive", buildJsonObject { put("sessionId", createdSessionId); put("archived", true) })
					.isSuccess,
			)
			awaitRow(repository, "sessions") { it.text("id") == createdSessionId && it["archived_at"] !is JsonNull }
			assertTrue(
				repository
					.mutate("session.archive", buildJsonObject { put("sessionId", createdSessionId); put("archived", false) })
					.isSuccess,
			)
			awaitRow(repository, "sessions") { it.text("id") == createdSessionId && it["archived_at"] is JsonNull }

			val assistantMessage =
				checkNotNull(
					liveChat.messages().lastOrNull { message -> message.role == "assistant" && message.id.toLongOrNull() != null },
				) { "Live assistant response was not mirrored" }
			val assistantMessageId = checkNotNull(assistantMessage.id.toLongOrNull())
			assertTrue(
				repository
					.mutate("message.react", buildJsonObject { put("messageId", assistantMessageId); put("type", "thumbs_up") })
					.isSuccess,
			)
			awaitReaction(repository, createdSessionId, assistantMessageId, "thumbs_up")
			assertTrue(
				repository
					.mutate("message.reaction.clear", buildJsonObject { put("messageId", assistantMessageId) })
					.isSuccess,
			)
			awaitReaction(repository, createdSessionId, assistantMessageId, null)

			val editedQuestion = "Edited Android live question $suffix"
			assertTrue(
				repository
					.mutate(
						"session.replace",
						buildJsonObject {
							put("sessionId", createdSessionId)
							put("messages", buildJsonArray { add(buildJsonObject { put("role", "user"); put("content", editedQuestion) }) })
						},
					)
					.isSuccess,
			)
			compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
				val messages = runBlocking { liveChat.messages() }.filter { message -> message.id.toLongOrNull() != null }
				messages.size == 1 && messages.single().content == editedQuestion
			}

			assertTrue(repository.mutate("session.clear", buildJsonObject { put("sessionId", createdSessionId) }).isSuccess)
			compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
				runBlocking { repository.rows("messages").none { it.text("session_id") == createdSessionId } }
			}
			chatCompleted = true
		} finally {
			voiceRecorder.discard()
			meetingRecorder.discard()
			detachChat?.invoke()
			chat?.close()
			sharedPath?.let { path -> repository.mutate("file.delete", buildJsonObject { put("path", path) }) }
			voicePath?.let { path -> repository.mutate("file.delete", buildJsonObject { put("path", path) }) }
			meetingPath?.let { path -> repository.mutate("file.delete", buildJsonObject { put("path", path) }) }
			cleanupRow(repository, "todo.delete", "todos", todoId)
			cleanupRow(repository, "event.delete", "events", eventId)
			sessionId?.let { id ->
				if (!chatCompleted) repository.mutate("chat.stop", buildJsonObject { put("sessionId", id) })
				repository.mutate("session.delete", buildJsonObject { put("sessionId", id) })
				runCatching { compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) { runBlocking { repository.rows("sessions").none { it.text("id") == id } } } }
			}
		}
		assertTrue("Live writes left failed outbox entries", repository.failedChanges().isEmpty())
	}

	private suspend fun verifyBidirectionalAndroidCalendar(repository: ClaraRepository) {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.READ_CALENDAR)
		instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.WRITE_CALENDAR)
		val suffix = System.currentTimeMillis().toString(36)
		val account = "clara-live-$suffix"
		val providerTitle = "Android provider event $suffix"
		val phoneUpdatedTitle = "Android provider event updated $suffix"
		val coreUpdatedTitle = "Clara linked event updated $suffix"
		val calendarId = createLiveCalendar(account)
		val providerEventId = createLiveProviderEvent(calendarId, providerTitle)
		var coreEventId: Int? = null
		try {
			val access = PhoneCalendarAccess(context)
			assertEquals(CalendarConfigurationResult.QUEUED, access.configure(setOf(calendarId.toString())))
			awaitCalendarOperationSettled("phone.calendar.configure")
			awaitRow(repository, "deviceCalendars") {
				it.text("provider_calendar_id") == calendarId.toString() && it.text("selected") == "true"
			}

			val service = checkNotNull(DataSyncService.INSTANCE) { "Live Pipe service stopped during calendar acceptance" }
			val firstScan = PhoneCalendarEvents(context, service.db).reconcileSelectedCalendars()
			assertTrue("Initial provider scan failed: ${firstScan.errors}", firstScan.errors.isEmpty())
			service.nudgeWrites()
			val importedLink =
				awaitRow(repository, "calendarLinks") {
					it.text("provider_calendar_id") == calendarId.toString() &&
						it.text("provider_event_id") == providerEventId.toString() &&
						it.text("ownership") == "device_only"
				}
			val linkId = checkNotNull(importedLink.text("id"))
			coreEventId = importedLink.text("entity_id")?.toIntOrNull()
			val importedId = checkNotNull(coreEventId) { "Imported provider event has no Clara id" }
			awaitRow(repository, "events") { it.text("id") == importedId.toString() && it.text("title") == providerTitle }

			updateLiveProviderEvent(providerEventId, phoneUpdatedTitle)
			val updateScan = PhoneCalendarEvents(context, service.db).reconcileSelectedCalendars()
			assertTrue("Updated provider scan failed: ${updateScan.errors}", updateScan.errors.isEmpty())
			service.nudgeWrites()
			awaitRow(repository, "events") {
				it.text("id") == importedId.toString() && it.text("title") == phoneUpdatedTitle
			}

			assertTrue(
				repository.mutate("phone.calendar.promote", buildJsonObject { put("link_id", linkId) }).isSuccess,
			)
			awaitRow(repository, "calendarLinks") { it.text("id") == linkId && it.text("ownership") == "linked" }
			assertTrue(
				repository
					.mutate(
						"event.update",
						buildJsonObject { put("id", importedId); put("title", coreUpdatedTitle) },
					).isSuccess,
			)
			awaitRow(repository, "events") {
				it.text("id") == importedId.toString() && it.text("title") == coreUpdatedTitle
			}
			awaitRow(repository, "calendarLinks") {
				it.text("id") == linkId && it.text("state") == "pending_update"
			}
			val writeBack = PhoneCalendarEvents(context, service.db).reconcileSelectedCalendars()
			assertTrue("Core-to-provider write failed: ${writeBack.errors}", writeBack.errors.isEmpty())
			assertTrue(
				"Unexpected duplicate Core-to-provider writes: ${writeBack.appliedWrites}",
				writeBack.appliedWrites in 0..1,
			)
			service.nudgeWrites()
			compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
				providerEventTitle(providerEventId) == coreUpdatedTitle
			}
			awaitCalendarOperationSettled("phone.calendar.write.result")

			assertEquals(CalendarConfigurationResult.QUEUED, access.disable())
			awaitCalendarOperationSettled("phone.calendar.configure")
			awaitRow(repository, "deviceCalendars") {
				it.text("provider_calendar_id") == calendarId.toString() && it.text("available") == "false"
			}
			assertEquals(coreUpdatedTitle, providerEventTitle(providerEventId))

			assertEquals(CalendarConfigurationResult.QUEUED, access.configure(setOf(calendarId.toString())))
			awaitCalendarOperationSettled("phone.calendar.configure")
			awaitRow(repository, "deviceCalendars") {
				it.text("provider_calendar_id") == calendarId.toString() && it.text("available") == "true"
			}

			assertEquals(CalendarConfigurationResult.QUEUED, access.deleteData())
			awaitCalendarOperationSettled("phone.calendar.purge")
			assertEquals(coreUpdatedTitle, providerEventTitle(providerEventId))
			assertTrue(
				"Linked Clara event was removed by Android category deletion",
				repository.rows("events").any { it.text("id") == importedId.toString() && it.text("title") == coreUpdatedTitle },
			)
		} finally {
			cleanupRow(repository, "event.delete", "events", coreEventId)
			deleteLiveCalendar(calendarId, account)
		}
		assertTrue("Calendar acceptance left failed writes", repository.failedChanges().isEmpty())
	}

	private fun awaitCalendarOperationSettled(op: String) {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val service = DataSyncService.INSTANCE ?: return@waitUntil false
			service.db.pendingOutbox(limit = 100, now = Long.MAX_VALUE).none { it.op == op } &&
				service.db.failedOutbox().none { it.op == op }
		}
	}

	private fun createLiveCalendar(account: String): Long {
		val values =
			ContentValues().apply {
				put(CalendarContract.Calendars.ACCOUNT_NAME, account)
				put(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
				put(CalendarContract.Calendars.NAME, account)
				put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, "Clara live acceptance")
				put(CalendarContract.Calendars.CALENDAR_COLOR, 0xffb4befe.toInt())
				put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
				put(CalendarContract.Calendars.OWNER_ACCOUNT, account)
				put(CalendarContract.Calendars.SYNC_EVENTS, 1)
				put(CalendarContract.Calendars.VISIBLE, 1)
				put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, "UTC")
			}
		return checkNotNull(context.contentResolver.insert(syncAdapterUri(CalendarContract.Calendars.CONTENT_URI, account), values)).lastPathSegment!!.toLong()
	}

	private fun createLiveProviderEvent(calendarId: Long, title: String): Long {
		val start = System.currentTimeMillis() + 86_400_000
		val values =
			ContentValues().apply {
				put(CalendarContract.Events.CALENDAR_ID, calendarId)
				put(CalendarContract.Events.TITLE, title)
				put(CalendarContract.Events.DESCRIPTION, "Production Clara calendar acceptance")
				put(CalendarContract.Events.DTSTART, start)
				put(CalendarContract.Events.DTEND, start + 3_600_000)
				put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
				put(CalendarContract.Events.AVAILABILITY, CalendarContract.Events.AVAILABILITY_BUSY)
				put(CalendarContract.Events.STATUS, CalendarContract.Events.STATUS_CONFIRMED)
			}
		return checkNotNull(context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, values)).lastPathSegment!!.toLong()
	}

	private fun updateLiveProviderEvent(providerEventId: Long, title: String) {
		assertEquals(
			1,
			context.contentResolver.update(
				ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, providerEventId),
				ContentValues().apply { put(CalendarContract.Events.TITLE, title) },
				null,
				null,
			),
		)
	}

	private fun providerEventTitle(providerEventId: Long): String? =
		context.contentResolver
			.query(
				ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, providerEventId),
				arrayOf(CalendarContract.Events.TITLE),
				null,
				null,
				null,
			)
			?.use { if (it.moveToFirst()) it.getString(0) else null }

	private fun deleteLiveCalendar(calendarId: Long, account: String) {
		context.contentResolver.delete(
			syncAdapterUri(ContentUris.withAppendedId(CalendarContract.Calendars.CONTENT_URI, calendarId), account),
			null,
			null,
		)
	}

	private fun syncAdapterUri(uri: Uri, account: String): Uri =
		uri
			.buildUpon()
			.appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
			.appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account)
			.appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
			.build()

	private suspend fun awaitRow(
		repository: ClaraRepository,
		entity: String,
		predicate: (JsonObject) -> Boolean,
	): JsonObject {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			runBlocking { repository.rows(entity).any(predicate) || repository.failedChanges().isNotEmpty() }
		}
		assertTrue("Live write failed for $entity: ${repository.failedChanges()}", repository.failedChanges().isEmpty())
		return checkNotNull(repository.rows(entity).firstOrNull(predicate)) { "Live $entity row did not arrive" }
	}

	private suspend fun cleanupRow(
		repository: ClaraRepository,
		op: String,
		entity: String,
		id: Int?,
	) {
		if (id == null) return
		repository.mutate(op, buildJsonObject { put("id", id) })
		runCatching {
			compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
				runBlocking { repository.rows(entity).none { it.text("id")?.toIntOrNull() == id } }
			}
		}
	}

	private fun awaitReaction(
		repository: ClaraRepository,
		sessionId: String,
		messageId: Long,
		expected: String?,
	) {
		compose.waitUntil(timeoutMillis = WRITE_TIMEOUT_MS) {
			val reactions =
				runBlocking {
					repository
						.read("sessions.reactions", buildJsonObject { put("sessionId", sessionId) })
						.getOrNull() as? JsonObject
				}.orEmpty()
			val actual = reactions[messageId.toString()]?.jsonPrimitive?.content
			if (expected == null) actual == null else actual == expected
		}
	}

	private fun JsonObject.text(key: String): String? = (this[key] as? JsonPrimitive)?.content

	private fun emptyParams(): JsonObject = buildJsonObject {}

	private companion object {
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_USER_ID = "claraUserId"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val ARG_AUTOMATION_RULE_ID = "automationRuleId"
		const val ARG_AUTOMATION_EVENT_ID = "automationEventId"
		const val ARG_AUTOMATION_ONLY = "automationOnly"
		const val PAIRING_TIMEOUT_MS = 4 * 60_000L
		const val RPC_TIMEOUT_MS = 30_000L
		// A durable write crosses Clara twice before it is visible locally: once for
		// the idempotent write acknowledgement and once for the following mirror
		// pull. Each Pipe request has its own 30-second transport timeout, so the
		// acceptance budget must cover both operations plus the sync-cycle nudge.
		const val WRITE_TIMEOUT_MS = 90_000L
		const val CHAT_TIMEOUT_MS = 300_000L
		val LOWERCASE_UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
	}
}
