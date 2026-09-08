package clara.app.system.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.database.ContentObserver
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.util.Log
import clara.app.system.accessibility.AccessibilityPolicyStore
import clara.app.system.automation.AutomationLocalScheduler
import clara.app.system.calendar.CalendarConfigurationResult
import clara.app.system.calendar.PhoneCalendarAccess
import clara.app.system.calendar.PhoneCalendarEvents
import clara.app.system.chat.CHAT_PREFERENCES_NAME
import clara.app.system.chat.CHAT_ACTIVE_SESSION_KEY
import clara.app.system.chat.ChatHistoryPage
import clara.app.system.chat.commitActiveChatSession
import clara.app.system.chat.loadChatHistoryUntilComplete
import clara.app.system.chat.shouldSelectAcknowledgedSession
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.contacts.PhoneContactAccessState
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneContextWork
import clara.app.system.contacts.shouldObservePhoneContactProvider
import clara.app.system.files.DownloadedFile
import clara.app.system.files.DurableUploadQueue
import clara.app.system.files.PipeFileTransfer
import clara.app.system.files.PendingUpload
import clara.app.system.files.PipeFileUpload
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.UploadCancellationOutcome
import clara.app.system.files.PhoneFolderAccess
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthCollector
import clara.app.system.identity.DeviceIdentity
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.notifications.withClaraAppearance
import clara.app.system.notifications.PhoneNotificationCommands
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.notifications.ReminderScheduler
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.pipe.PipeConnection
import clara.app.system.pipe.WebSocketPipeConnector
import clara.app.system.pipe.auth
import clara.app.system.pipe.fileGet
import clara.app.system.pipe.hello
import clara.app.system.pipe.ping
import clara.app.system.pipe.rpc
import clara.app.system.pipe.streamSub
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.SyncEngine
import clara.app.system.sync.CHAT_LOCAL_CREATED_AT
import clara.app.system.sync.CHAT_LOCAL_ORDER_AFTER_ID
import clara.app.system.sync.payloadObject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicLong

data class ChatWriteAck(
	val idemKey: String,
	val sessionId: String,
	val runId: String?,
	val userMessageId: Long?,
	val assistantMessageId: Long?,
)

data class ChatStreamChunk(
	val sessionId: String,
	val runId: String?,
	val assistantMessageId: Long?,
	val eventIndex: Long?,
	val event: JsonObject,
)

data class ChatStreamEnd(
	val sessionId: String,
	val runId: String?,
	val assistantMessageId: Long?,
)

internal data class ChatStreamSubscription(
	val sessionId: String,
	val runId: String,
) {
	fun matches(
		endedSessionId: String,
		endedRunId: String?,
	): Boolean = sessionId == endedSessionId && (endedRunId == null || runId == endedRunId)
}

internal fun runningChatStreamSubscription(
	activeSessionId: String,
	runRows: List<JsonObject>,
): ChatStreamSubscription? =
	runningChatStreamSubscriptions(runRows).firstOrNull { it.sessionId == activeSessionId }

internal fun runningChatStreamSubscriptions(runRows: List<JsonObject>): List<ChatStreamSubscription> =
	runRows
		.asSequence()
		.filter { it["status"]?.jsonPrimitive?.content == "running" }
		.mapNotNull { row ->
			val sessionId = row["ref_id"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return@mapNotNull null
			val runId = row["id"]?.jsonPrimitive?.content?.takeIf(String::isNotBlank) ?: return@mapNotNull null
			val updatedAt = row["updated_at"]?.jsonPrimitive?.longOrNull ?: 0L
			Triple(updatedAt, runId, ChatStreamSubscription(sessionId, runId))
		}
		.groupBy { it.third.sessionId }
		.values
		.mapNotNull { candidates ->
			candidates.maxWithOrNull(compareBy<Triple<Long, String, ChatStreamSubscription>> { it.first }.thenBy { it.second })
		}
		.map { it.third }
		.sortedBy { it.sessionId }

internal fun resumableChatStreamSubscription(
	activeSessionId: String,
	runRows: List<JsonObject>,
	current: ChatStreamSubscription?,
): ChatStreamSubscription? =
	runningChatStreamSubscription(activeSessionId, runRows) ?: current?.takeIf { it.sessionId == activeSessionId }

/**
 * The phone's live Clara channel: a remoteMessaging foreground service with a
 * persistent notification. Owns the PipeConnection + SyncEngine lifecycle.
 *
 * Handshake:
 *   hello {role:"phone"} → hello.ack
 *   auth {phonePubkey, signature[, pairingToken]} → auth.ack
 * First pairing uses the one-time QR token; afterwards only the pubkey
 * is needed for the registry check.
 *
 * Pairing state and connection state live in the COMPANION (static): the
 * activity writes pairing before the service instance exists (FGS start is
 * async) and observes state from the companion, so neither side ever races
 * on [INSTANCE].
 */
class DataSyncService : Service() {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
	@Volatile
	private var startRequested = false

	lateinit var identity: DeviceIdentity
		private set
	lateinit var db: MirrorDb
		private set
	lateinit var engine: SyncEngine
		private set

	@Volatile
	private var endpoint: BoxEndpoint? = null

	@Volatile
	private var dialing: Job? = null

	@Volatile
	private var activeConn: PipeConnection? = null
	private val chatStreamLock = Any()
	private val activeChatStreams = mutableMapOf<String, ChatStreamSubscription>()
	private val chatStreamCursors = mutableMapOf<String, Long>()
	private val fileTransfer by lazy {
		PipeFileTransfer(File(cacheDir, "clara-downloads")) { remote, offset, onFrame ->
			val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			conn.collectFile(
				conn.fileGet(remote.source.wireName, remote.key, offset),
				onFrame = onFrame,
			)
		}
	}

	private val calendarMutex = Mutex()
	private var calendarJob: Job? = null
	private var calendarObserver: ContentObserver? = null
	private val contactMutex = Mutex()
	private var contactJob: Job? = null
	private var contactObserver: ContentObserver? = null
	private val healthMutex = Mutex()
	private var healthJob: Job? = null
	private var lastHealthCollectionAttemptAt = 0L
	private var uploadDrainJob: Job? = null
	private val chatHistoryJobs = mutableMapOf<String, Job>()
	private val uploadStore by lazy { LocalUploadStore(this) }

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onCreate() {
		super.onCreate()
		// Keystore and encrypted SQLite initialization can contend with background
		// sync for seconds. A Service shares the app's main thread, so performing
		// either here freezes every visible Activity even though the service itself
		// has an IO scope.
		scope.launch { initializeStorageAndTransport() }
	}

	private suspend fun initializeStorageAndTransport() {
		val initializedIdentity = DeviceIdentity(this)
		val initializedDb = MirrorDb(this)
		try {
			kotlin.coroutines.coroutineContext.ensureActive()
			identity = initializedIdentity
			db = initializedDb
			engine = SyncEngine(scope, db)
			// Restore the paired user after the box has confirmed the device.
			pairedUser = prefs().getString(KEY_USER, null)
			// Remove credentials and endpoint data written by older transport
			// builds. QR pairing secrets are memory-only; Cloudflare bearer access
			// is persisted only as part of the selected endpoint.
			prefs().edit().remove(KEY_PAIRING_TOKEN).remove(KEY_PIN).remove(KEY_HOST).remove(KEY_RUNG).remove(KEY_LEGACY_ADDRESS).remove(KEY_LEGACY_PORT).apply()
			wireEngine()
			if (db.recoverOldestMissingChatSession("chat-${UUID.randomUUID()}") != null) invalidateChatSession()
			// Keep startup schedule writes on this service-owned helper. MainActivity
			// used to open a second writer concurrently, which could exhaust SQLite's
			// busy timeout and crash the whole app from an uncaught IO coroutine.
			ReminderScheduler.reconcile(this, db, force = true)
			AutomationLocalScheduler.reconcile(this, db, force = true)
			kotlin.coroutines.coroutineContext.ensureActive()
			INSTANCE = this
			refreshCalendarIntegration()
			refreshContactIntegration()
			scheduleHealthCollection(force = true)
			if (startRequested && hasPairing(this)) configureSavedEndpoint()
		} catch (error: Throwable) {
			initializedDb.close()
			if (error is CancellationException) throw error
			Log.e(TAG, "Could not initialize encrypted sync storage", error)
			lastError = "Clara's encrypted local storage could not be opened"
			notifyObservers()
			stopSelf()
		}
	}

	override fun onStartCommand(
		intent: Intent?,
		flags: Int,
		startId: Int,
	): Int {
		startForegroundMessaging()
		startRequested = true
		if (!::engine.isInitialized) {
			Unit
		} else if (connected) {
			// App reopened while already live — don't disturb the connection.
			Unit
		} else if (hasPairing(this)) {
			configureSavedEndpoint()
		}
		return if (keepLiveInBackground(this)) START_STICKY else START_NOT_STICKY
	}

	override fun onDestroy() {
		dialing?.cancel()
		calendarJob?.cancel()
		calendarObserver?.let { contentResolver.unregisterContentObserver(it) }
		calendarObserver = null
		contactJob?.cancel()
		contactObserver?.let { contentResolver.unregisterContentObserver(it) }
		contactObserver = null
		healthJob?.cancel()
		uploadDrainJob?.cancel()
		activeConn?.close()
		if (::engine.isInitialized) engine.stop()
		scope.cancel()
		if (::db.isInitialized) db.close()
		if (INSTANCE == this) INSTANCE = null
		connected = false
		notifyObservers()
		super.onDestroy()
	}

	private fun wireEngine() {
		engine.onChatSessionInvalidated = { invalidateChatSession() }
		engine.onSynced = {
			ClaraNotifications.reconcile(this, db)
			PhoneNotificationCommands.reconcile(this, db)
			PhoneDeviceCommands.reconcile(this, db)
			PhoneContextWork.reconcile(this)
			ReminderScheduler.reconcile(this, db)
			AutomationLocalScheduler.reconcile(this, db)
			publishDataRevision()
			ClaraDataNotifications.notifyChanged(this)
			notifyObservers()
			refreshCalendarIntegration()
			scheduleHealthCollection()
			resumeRunningChatStreams()
		}
		engine.onOutboxChanged = {
			publishDataRevision()
			ClaraDataNotifications.notifyChanged(this)
		}
		engine.onWriteAcked = { op, idemKey, ref ->
			Log.i(TAG, "write acked: $idemKey ref=${ref?.toString() ?: "null"}")
			if (op.startsWith("phone.notification.")) PhoneNotificationSettings(this).markSynced()
			if (op.startsWith("phone.calendar.")) PhoneCalendarAccess(this).markSynced()
			if (op == "phone.calendar.configure") {
				PhoneCalendarAccess(this).markConfigurationAcknowledged(idemKey, db)
			}
			if (op == "phone.contact.scan.finish" || op == "phone.contact.configure" || op == "phone.contact.purge") {
				PhoneContactAccess(this).markSynced()
			}
			if (op.startsWith("phone.context.")) PhoneContextAccess(this).markSynced(idemKey)
			if (op.startsWith("phone.health.")) PhoneHealthAccess(this).markSynced(op, idemKey)
			if (op == "chat.send" || op == "chat.steer") {
				val sid = (ref?.get("sessionId") as? JsonPrimitive)?.content
				if (sid != null) {
					val runId = (ref["runId"] as? JsonPrimitive)?.content
					val userMessageId = (ref["userMessageId"] as? JsonPrimitive)?.longOrNull
					val assistantMessageId = (ref["assistantMessageId"] as? JsonPrimitive)?.longOrNull
					val preferences = getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE)
					val requestedSession =
						runCatching { db.outboxItem(idemKey)?.payloadObject()?.get("sessionId")?.jsonPrimitive?.content }
							.getOrNull()
					// Only a send from the unassigned new-chat surface may choose the
					// returned session. A late ack from an existing chat must not overwrite
					// a newer user selection in durable preferences.
					if (shouldSelectAcknowledgedSession(preferences.getString(CHAT_ACTIVE_SESSION_KEY, null), requestedSession)) {
						reportChatSelectionStorage(commitActiveChatSession(preferences, sid))
					}
					// Canonical ids must reach the optimistic row before any assistant
					// stream frame can be rendered and sorted against it.
					deliverChatAckBeforeStream(
						ChatWriteAck(idemKey, sid, runId, userMessageId, assistantMessageId),
						::notifyChatAcks,
					) { streamSession(sid, runId) }
				}
			}
		}
	}

	fun collectHealthNow() {
		scheduleHealthCollection(force = true)
	}

	private fun scheduleHealthCollection(force: Boolean = false) {
		if (!PhoneHealthAccess(this).hasConfiguredCollection()) return
		val current = System.currentTimeMillis()
		if (!force && current - lastHealthCollectionAttemptAt < HEALTH_COLLECTION_INTERVAL_MS) return
		if (healthJob?.isActive == true) return
		healthJob =
			scope.launch {
				healthMutex.withLock {
					lastHealthCollectionAttemptAt = System.currentTimeMillis()
					val access = PhoneHealthAccess(this@DataSyncService)
					access.reconcile(db)
					val report = PhoneHealthCollector(this@DataSyncService, access).collect(db, background = false)
					if (report.errors.isNotEmpty()) {
						Log.w(TAG, "Health Connect collection failed: ${report.errors.joinToString()}")
					}
					if (report.batches > 0) engine.nudgeWrites()
				}
			}
	}

	private fun refreshCalendarIntegration() {
		val state = PhoneCalendarAccess(this).state()
		if (state.consented && state.readGranted) {
			registerCalendarObservers()
		} else {
			unregisterCalendarObservers()
		}
		if (state.consented) scheduleCalendarReconciliation(delayMs = 0)
	}

	private fun registerCalendarObservers() {
		if (!PhoneCalendarAccess(this).hasReadPermission()) {
			unregisterCalendarObservers()
			return
		}
		if (calendarObserver != null) return
		val observer =
			object : ContentObserver(Handler(Looper.getMainLooper())) {
				override fun onChange(
					selfChange: Boolean,
					uri: android.net.Uri?,
				) {
					scheduleCalendarReconciliation(CALENDAR_OBSERVER_DEBOUNCE_MS)
				}
			}
		calendarObserver = observer
		for (
			uri in
				listOf(
					CalendarContract.Calendars.CONTENT_URI,
					CalendarContract.Events.CONTENT_URI,
					CalendarContract.Attendees.CONTENT_URI,
					CalendarContract.Reminders.CONTENT_URI,
					CalendarContract.ExtendedProperties.CONTENT_URI,
				)
		) {
			runCatching { contentResolver.registerContentObserver(uri, true, observer) }
				.onFailure { Log.w(TAG, "Could not observe Android calendar provider", it) }
		}
	}

	private fun unregisterCalendarObservers() {
		calendarObserver?.let { contentResolver.unregisterContentObserver(it) }
		calendarObserver = null
	}

	private fun scheduleCalendarReconciliation(delayMs: Long) {
		calendarJob?.cancel()
		calendarJob =
			scope.launch {
				delay(delayMs)
				calendarMutex.withLock {
					val configuration = PhoneCalendarAccess(this@DataSyncService).reconcile()
					val report = PhoneCalendarEvents(this@DataSyncService, db).reconcileSelectedCalendars()
					if (report.errors.isNotEmpty()) {
						Log.w(TAG, "Android calendar reconciliation failed: ${report.errors.joinToString()}")
					}
					if (
						configuration == CalendarConfigurationResult.QUEUED ||
						report.queuedUpserts > 0 ||
						report.queuedRemovals > 0 ||
						report.appliedWrites > 0 ||
						report.failedWrites > 0
					) {
						engine.nudgeWrites()
					}
				}
			}
	}

	private fun refreshContactIntegration() {
		val state = PhoneContactAccess(this).state()
		refreshContactObserverRegistration(state)
		if (state.consented && state.enabled) scheduleContactReconciliation(delayMs = 0)
	}

	private fun refreshContactObserverRegistration() {
		refreshContactObserverRegistration(PhoneContactAccess(this).state())
	}

	private fun refreshContactObserverRegistration(state: PhoneContactAccessState) {
		val shouldObserve = shouldObservePhoneContactProvider(state.consented, state.enabled, state.readGranted)
		if (!shouldObserve) {
			contactObserver?.let { contentResolver.unregisterContentObserver(it) }
			contactObserver = null
			return
		}
		if (contactObserver != null) return
		val observer =
			object : ContentObserver(Handler(Looper.getMainLooper())) {
				override fun onChange(
					selfChange: Boolean,
					uri: android.net.Uri?,
				) {
					scheduleContactReconciliation(CONTACT_OBSERVER_DEBOUNCE_MS)
				}
			}
		var registered = false
		for (uri in listOf(ContactsContract.Contacts.CONTENT_URI, ContactsContract.Data.CONTENT_URI)) {
			runCatching { contentResolver.registerContentObserver(uri, true, observer); registered = true }
				.onFailure { Log.w(TAG, "Could not observe Android contact provider", it) }
		}
		if (registered) contactObserver = observer
	}

	private fun scheduleContactReconciliation(delayMs: Long) {
		contactJob?.cancel()
		contactJob =
			scope.launch {
				delay(delayMs)
				contactMutex.withLock {
					if (PhoneContactAccess(this@DataSyncService).reconcile(db) == clara.app.system.contacts.PhoneContactSyncResult.QUEUED) {
						engine.nudgeWrites()
					}
					refreshContactObserverRegistration()
				}
			}
	}

	private fun invalidateChatSession() {
		reportChatSelectionStorage(
			commitActiveChatSession(getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE), null),
		)
		notifyChatSessionInvalidated()
	}

	private fun reportChatSelectionStorage(saved: Boolean) {
		if (saved) {
			ClaraNotifications.cancelProblem(this, PROBLEM_CHAT_SELECTION_STORAGE)
		} else {
			ClaraNotifications.postProblem(
				this,
				PROBLEM_CHAT_SELECTION_STORAGE,
				"Chat selection wasn’t saved",
				"Clara received the chat update, but this phone could not retain its session locally. Free storage, then reopen Chat.",
				"CHAT",
			)
		}
	}

	// --- pairing + endpoint ----------------------------------------------------

	/**
	 * If the service is already running (re-pairing), pick up the freshly
	 * saved pairing and re-dial Clara.
	 */
	fun reconfigure() {
		configureSavedEndpoint()
	}

	private fun configureSavedEndpoint() {
		setEndpoint(endpointFromPrefs(prefs()) ?: return)
	}

	private fun setEndpoint(newEndpoint: BoxEndpoint) {
		endpoint = newEndpoint
		dial()
	}

	/** Retry the paired endpoint. */
	private fun dial() {
		dialing?.cancel()
		val ep = endpoint ?: return
		dialing =
			scope.launch {
				// Cancellation asks a bounded catch-up to stop; the coordinator below
				// also waits for its socket and engine to finish closing before this
				// live channel can become their replacement.
				ClaraBackgroundSync.cancelActive()
				while (isActive) {
					activeConn?.close()
					var attempt: PipeConnection? = null
					Log.i(TAG, "dialing ${ep.routeName.lowercase()}")
					try {
						val stopDialing = PipeTransportCoordinator.withTransport {
							kotlin.coroutines.coroutineContext.ensureActive()
							val conn = openConnection(ep)
							attempt = conn
							activeConn = conn
							conn.onPush = { frame -> routePush(frame) }
							val phone = identity.publicKeyBase64
							val hello = conn.request(conn.hello("phone"), timeoutMs = 20_000, expectTypes = setOf("hello.ack", "hello.reject"))
							val t = (hello["t"] as? JsonPrimitive)?.content
							if (t != "hello.ack") {
								Log.w(TAG, "hello rejected: $hello")
								lastError = "hello rejected: $hello"
								conn.close()
								return@withTransport false
							}
							val challenge = (hello["authChallenge"] as? JsonPrimitive)?.content
							if (challenge.isNullOrBlank()) {
								lastError = "Box did not provide a secure phone challenge"
								conn.close()
								return@withTransport false
							}
							val qrToken = pendingPairingToken
							// Pairing secrets live only for this process and are cleared after
							// the first successful possession-proven auth.
							val signature = identity.signAuthChallenge(challenge)
							val authFrame = conn.auth(phone, signature, pairingToken = qrToken, label = android.os.Build.MODEL)
							val auth = conn.request(authFrame, timeoutMs = 20_000, expectTypes = setOf("auth.ack", "auth.reject"))
							val authT = (auth["t"] as? JsonPrimitive)?.content
							if (authT != "auth.ack") {
								val reason = (auth["reason"] as? JsonPrimitive)?.content
								// A reject is permanent for the proof just presented. Never
								// retain or automatically replay a token, and never expose the
								// raw protocol frame through UI state or notifications.
								pendingPairingToken = null
								Log.w(TAG, "auth rejected: ${reason ?: "unknown"}")
								lastError = authRejectionMessage(reason, qrToken != null)
								connected = false
								conn.close()
								notifyObservers()
								return@withTransport true
							}
							// Auth OK: the box tells us the bound user (authoritative
							// for QR pairing) — persist it and consume one-time secrets.
							val authUser = (auth["user"] as? JsonPrimitive)?.content
							if (authUser != null) {
								pairedUser = authUser
								prefs().edit().putString(KEY_USER, authUser).apply()
							}
							pendingPairingToken = null
							pairedDeviceId = (auth["deviceId"] as? JsonPrimitive)?.content
							engine.adopt(conn)
							connected = true
							lastError = null
							notifyObservers()
							resumeTrackedChatStreams()
							drainUploads()
							// Connected: the engine's cycle loop now drives sync.
							// Wait for the connection to die, then re-dial.
							Log.i(TAG, "connected to ${ep.routeName.lowercase()} user=$pairedUser")
							awaitClosed(conn)
							connected = false
							lastError = "pipe closed — reconnecting"
							notifyObservers()
							false
						}
						if (stopDialing) return@launch
					} catch (t: kotlinx.coroutines.CancellationException) {
						// Dial was superseded by a new pairing —
						// release only this attempt, never a replacement loop's socket.
						activeConn = releaseOwnedConnection(attempt, activeConn) { it.close() }
						throw t
					} catch (t: Throwable) {
						// Full stack in logcat — the UI only shows the message, and
						// field failures (TLS, crypto, dial) are otherwise invisible.
						Log.w(TAG, "${ep.routeName.lowercase()} dial failed", t)
						lastError = t.message ?: "dial failed"
						connected = false
						notifyObservers()
					}
					delay(RETRY_MS)
				}
			}
	}

	private fun openConnection(
		ep: BoxEndpoint,
	): PipeConnection =
		WebSocketPipeConnector(
			scope,
			ep,
			connectTimeoutMs = 30_000,
		)

	private suspend fun awaitClosed(conn: PipeConnection) {
		val heartbeat = PipeHeartbeatPolicy(HEARTBEAT_TICKS)
		while (conn.isOpen) {
			delay(500)
			if (heartbeat.onTick(conn.inFlightRequestCount)) {
				val alive =
					runCatching {
						conn.request(conn.ping(), timeoutMs = 10_000, expectTypes = setOf("pong"))
					}.isSuccess
				// Core intentionally processes ordinary frames in wire order. A
				// long RPC can therefore delay a pong; never tear down a socket
				// that gained application work while the heartbeat was waiting.
				if (!alive && conn.inFlightRequestCount == 0) conn.close()
			}
		}
	}

	// --- chat (app-facing) ------------------------------------------------------

	/** Enqueue a chat.send; the box acks with the session id (auto-created if new). */
	fun sendChat(
		content: String,
		sessionId: String?,
		temperature: Double,
		skillId: String?,
		idemKey: String = "chat-${UUID.randomUUID()}",
		localCreatedAt: Long = System.currentTimeMillis(),
		localOrderAfterId: Long? = null,
	): Boolean {
		val payload =
			buildJsonObject {
				put("content", content)
				if (sessionId != null) put("sessionId", sessionId)
				put("temperature", temperature)
				skillId?.takeIf(String::isNotBlank)?.let { put("skillId", it) }
				put(CHAT_LOCAL_CREATED_AT, localCreatedAt)
				localOrderAfterId?.let { put(CHAT_LOCAL_ORDER_AFTER_ID, it) }
			}
		return db.enqueueOutbox("chat.send", payload, idemKey).also {
			if (it) engine.nudgeWrites()
		}
	}

	fun retryWrite(idemKey: String): Boolean =
		db.retryOutbox(idemKey).also { retried ->
			if (retried) engine.nudgeWrites()
		}

	/** Queue any Core mutation on the crash-safe idempotent outbox. */
	fun enqueueWrite(
		op: String,
		payload: JsonObject,
		idemKey: String = "app-${UUID.randomUUID()}",
	): Boolean =
		db.enqueueOutbox(op, payload, idemKey).also { queued ->
			if (queued) engine.nudgeWrites()
		}

	fun nudgeWrites() = engine.nudgeWrites()

	fun nudge() = engine.nudge()

	/**
	 * Populate an uncached conversation without making chat selection itself a
	 * network operation. A complete cache is a strict zero-request fast path.
	 */
	fun ensureChatHistoryCached(sessionId: String) {
		if (sessionId.isBlank() || !::db.isInitialized || db.chatHistoryCacheState(sessionId).complete) return
		synchronized(chatHistoryJobs) {
			for ((otherSession, job) in chatHistoryJobs.toMap()) {
				if (otherSession != sessionId) {
					job.cancel()
					chatHistoryJobs.remove(otherSession)
				}
			}
			if (chatHistoryJobs[sessionId]?.isActive == true) return
			chatHistoryJobs[sessionId] =
				scope.launch {
					var retryDelayMs = 1_000L
					try {
						while (isActive && !db.chatHistoryCacheState(sessionId).complete) {
							try {
								loadChatHistoryUntilComplete(
									readState = { db.chatHistoryCacheState(sessionId) },
									fetchAndCommitPage = { beforeId ->
										engine.updateCanonicalCache { conn ->
											requestChatHistoryPage(conn, sessionId, beforeId).also { page ->
												require(page.nextBeforeId == null || page.nextBeforeId > 0) { "Invalid chat history continuation" }
												if (beforeId != null && page.nextBeforeId != null) {
													require(page.nextBeforeId < beforeId) { "Chat history pagination made no progress" }
												}
												db.applyChatHistoryPage(sessionId, page.rows, page.nextBeforeId)
											}
										}
									},
									onPageVisible = {
										publishDataRevision()
										ClaraDataNotifications.notifyChanged(this@DataSyncService)
									},
								)
								engine.nudge()
							} catch (error: CancellationException) {
								throw error
							} catch (error: Throwable) {
								if (engine.connector?.isOpen != true) return@launch
								engine.nudge()
								Log.w(TAG, "Could not finish cached chat history", error)
								delay(retryDelayMs)
								retryDelayMs = (retryDelayMs * 2).coerceAtMost(30_000L)
							}
						}
					} finally {
						synchronized(chatHistoryJobs) { chatHistoryJobs.remove(sessionId) }
					}
				}
		}
	}

	private suspend fun requestChatHistoryPage(
		conn: PipeConnection,
		sessionId: String,
		beforeId: Long?,
	): ChatHistoryPage {
		val params =
			buildJsonObject {
				put("sessionId", sessionId)
				put("limit", 100)
				if (beforeId != null) put("beforeId", beforeId)
			}
		val response = conn.request(conn.rpc("sessions.messages", params), timeoutMs = 45_000).jsonObject
		if (response["ok"]?.jsonPrimitive?.booleanOrNull != true) {
			error((response["error"] as? JsonPrimitive)?.content ?: "Could not load chat history")
		}
		val result = (response["result"] ?: JsonNull).jsonObject
		require(result["sessionId"]?.jsonPrimitive?.content == sessionId) { "Core returned another conversation" }
		val rows = linkedMapOf<String, String>()
		for (element in result["messages"] as? JsonArray ?: error("Core returned no chat messages")) {
			val row = element.jsonObject
			val id = requireNotNull(row["id"]?.jsonPrimitive?.longOrNull)
			rows["messages:$id"] = row.toString()
		}
		val nextBeforeId = (result["nextBeforeId"] as? JsonPrimitive)?.longOrNull
		return ChatHistoryPage(rows, nextBeforeId)
	}

	fun contactAccessChanged() {
		refreshContactObserverRegistration()
		engine.nudgeWrites()
	}

	/** Execute an authenticated request/response operation over the live pipe. */
	suspend fun rpc(
		method: String,
		params: JsonObject = JsonObject(emptyMap()),
	): JsonElement =
		retryTimedOutPipeRead {
			performPipeIo {
				val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
				val response = conn.request(conn.rpc(method, params), timeoutMs = 45_000)
				if (response["ok"]?.jsonPrimitive?.booleanOrNull != true) {
					val reason = (response["error"] as? JsonPrimitive)?.content ?: "Request failed"
					error(reason)
				}
				(response["result"] ?: JsonNull).also { result ->
					if (method !in PRIVATE_SESSION_RPC_METHODS) db.cacheRpc(method, params, result)
				}
			}
		}

	/** Download into app-private cache; publication occurs only after SHA-256 verification. */
	suspend fun downloadFile(
		remote: RemoteFile,
		expectedSha256: String? = null,
	): DownloadedFile = performPipeIo { fileTransfer.download(remote, expectedSha256) }

	/** Upload a local staged file over the currently authenticated pipe. */
	suspend fun uploadFile(
		pending: PendingUpload,
		onProgress: (sent: Long, total: Long) -> Unit = { _, _ -> },
	): UploadResult =
		DurableUploadQueue.upload(uploadStore, pending) { current ->
			performPipeIo {
				val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
				PipeFileUpload(conn).upload(current, onProgress)
			}
		}

	/** Drain every durable staged upload independently of which screen is visible. */
	fun drainUploads() {
		if (!connected || uploadDrainJob?.isActive == true) return
		uploadDrainJob =
			scope.launch {
				val conn = engine.connector?.takeIf { it.isOpen } ?: return@launch
				val cancellations =
					DurableUploadQueue.drainCancellations(uploadStore) { pending ->
						PipeFileUpload(conn).cancel(pending.uploadId)
					}
				val report =
					DurableUploadQueue.drain(uploadStore) { pending ->
						PipeFileUpload(conn).upload(pending)
					}
				if (report.completed > 0 || cancellations.cancelled > 0 || cancellations.completed > 0 || cancellations.deletionPending > 0) {
					publishDataRevision()
					ClaraDataNotifications.notifyChanged(this@DataSyncService)
				}
				if (cancellations.failures.isNotEmpty()) {
					Log.w(TAG, "${cancellations.failures.size} staged cancellation(s) remain queued: ${cancellations.failures.joinToString()}")
				}
				if (cancellations.failures.isNotEmpty() || cancellations.deletionPending > 0) {
					ClaraBackgroundSync.enqueueCatchUp(this@DataSyncService)
				}
				if (report.failures.isNotEmpty()) {
					Log.w(TAG, "${report.failures.size} staged upload(s) remain queued: ${report.failures.joinToString()}")
				}
			}
	}

	/** Discard a resumable upload from Core after a deliberate user cancellation. */
	suspend fun cancelUpload(uploadId: String): UploadCancellationOutcome {
		return try {
			DurableUploadQueue.cancel(uploadStore, uploadId) {
				performPipeIo {
					val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
					PipeFileUpload(conn).cancel(uploadId)
				}
			}
		} catch (cancelled: CancellationException) {
			throw cancelled
		} catch (error: Throwable) {
			ClaraBackgroundSync.enqueueCatchUp(this)
			DurableUploadQueue.queueCancellation(uploadStore, uploadId)
		}
	}

	fun mirrorRows(entity: String): List<JsonObject> =
		db.projectedRows(entity)

	/** Subscribe to a session's run stream (fire-and-forget; chunks are push frames). */
	fun streamSession(
		sessionId: String,
		runId: String? = null,
		force: Boolean = false,
	) {
		val conn = engine.connector ?: return
		if (!conn.isOpen) return
		val subscription = runId?.let { ChatStreamSubscription(sessionId, it) }
		if (subscription != null) {
			synchronized(chatStreamLock) {
				if (!force && activeChatStreams[subscription.runId] == subscription) return
				activeChatStreams[subscription.runId] = subscription
			}
		}
		scope.launch {
			val cursor = runId?.let { synchronized(chatStreamLock) { chatStreamCursors[it] } }
			runCatching { conn.sendFrame(conn.streamSub(sessionId, runId, cursor)) }
				.onFailure { Log.w(TAG, "chat stream subscription failed; retaining it for reconnect", it) }
		}
	}

	fun resumeChatSession(
		sessionId: String,
		force: Boolean = false,
	) {
		val current = synchronized(chatStreamLock) { activeChatStreams.values.firstOrNull { it.sessionId == sessionId } }
		val target = resumableChatStreamSubscription(sessionId, db.projectedRows("runs"), current) ?: return
		streamSession(target.sessionId, target.runId, force)
	}

	private fun resumeTrackedChatStreams() {
		val subscriptions = synchronized(chatStreamLock) { activeChatStreams.values.toList() }
		for (subscription in subscriptions) streamSession(subscription.sessionId, subscription.runId, force = true)
	}

	private fun resumeRunningChatStreams() {
		for (subscription in runningChatStreamSubscriptions(db.projectedRows("runs"))) {
			streamSession(subscription.sessionId, subscription.runId)
		}
		val sessionId =
			getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE)
				.getString(CHAT_ACTIVE_SESSION_KEY, null)
				?: return
		resumeChatSession(sessionId)
	}

	/** Route pipe push frames (stream.chunk / stream.end). */
	private fun routePush(frame: kotlinx.serialization.json.JsonObject) {
		val t = (frame["t"] as? JsonPrimitive)?.content ?: return
		if (t == "event.push") {
			if ((frame["type"] as? JsonPrimitive)?.content == "sync.available") engine.nudge()
			return
		}
		val sessionId = (frame["sessionId"] as? JsonPrimitive)?.content ?: return
		when (t) {
			"stream.chunk" -> {
				val event = frame["event"] as? kotlinx.serialization.json.JsonObject ?: return
				val chunk =
					ChatStreamChunk(
						sessionId = sessionId,
						runId = (frame["runId"] as? JsonPrimitive)?.content,
						assistantMessageId = (frame["assistantMessageId"] as? JsonPrimitive)?.longOrNull,
						eventIndex = (frame["eventIndex"] as? JsonPrimitive)?.longOrNull,
						event = event,
					)
				if (chunk.runId != null && chunk.eventIndex != null) {
					synchronized(chatStreamLock) {
						chatStreamCursors[chunk.runId] = maxOf(chatStreamCursors[chunk.runId] ?: -1L, chunk.eventIndex)
					}
				}
				for (l in streamListeners) runCatching { l(chunk) }
			}

			"stream.end" -> {
				// The final message lands in the next sync — catch up now.
				engine.nudge()
				val end =
					ChatStreamEnd(
						sessionId,
						(frame["runId"] as? JsonPrimitive)?.content,
						(frame["assistantMessageId"] as? JsonPrimitive)?.longOrNull,
					)
				synchronized(chatStreamLock) {
					end.runId?.let {
						activeChatStreams.remove(it)
						chatStreamCursors.remove(it)
					}
				}
				for (l in streamEndListeners) runCatching { l(end) }
			}

			"stream.reject" -> {
				// No live stream to attach to (run already finished past the replay
				// window, or run_in_progress). The message still arrives via sync
				// catch-up — settle the UI's live bubble and nudge a sync.
				val reason = (frame["reason"] as? JsonPrimitive)?.content ?: "unknown"
				Log.w(TAG, "stream rejected: $reason (session $sessionId)")
				engine.nudge()
				val end = ChatStreamEnd(sessionId, (frame["runId"] as? JsonPrimitive)?.content, null)
				synchronized(chatStreamLock) {
					end.runId?.let {
						activeChatStreams.remove(it)
						chatStreamCursors.remove(it)
					}
				}
				for (l in streamEndListeners) runCatching { l(end) }
			}

			else -> {
				Unit
			} // pong, rejects, etc.
		}
	}

	private fun notifyChatAcks(ack: ChatWriteAck) {
		notifyChatAck(ack)
	}

	private fun prefs(): SharedPreferences = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private fun stopForUnpair() {
		dialing?.cancel()
		endpoint = null
		activeConn?.close()
		engine.stop()
		scope.cancel()
		db.close()
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	// --- foreground notification --------------------------------------------------

	private fun startForegroundMessaging() {
		val nm = getSystemService(NotificationManager::class.java)
		if (nm.getNotificationChannel(CHANNEL) == null) {
			nm.createNotificationChannel(NotificationChannel(CHANNEL, "Clara sync", NotificationManager.IMPORTANCE_LOW))
		}
		startForeground(NOTIF_ID, liveNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
	}

	private fun updateForegroundNotification() {
		getSystemService(NotificationManager::class.java).notify(NOTIF_ID, liveNotification())
	}

	private fun liveNotification(): Notification {
		val builder =
			androidx.core.app.NotificationCompat
				.Builder(this, CHANNEL)
				.withClaraAppearance(this)
				.setContentTitle("Clara")
				.setContentText(liveNotificationText(connected, lastError))
				.setSmallIcon(clara.app.system.R.drawable.ic_stat_clara)
				.setOnlyAlertOnce(true)
				.setOngoing(true)
		packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
			builder.setContentIntent(
				PendingIntent.getActivity(
					this,
					0,
					launch,
					PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
				),
			)
		}
		return builder.build()
	}

	companion object {
		private const val TAG = "DataSyncService"
		const val CHANNEL = "clara_sync"
		const val NOTIF_ID = 1
		private const val PREFS_NAME = "pairing"
		private const val KEY_BOX_PUBKEY = "box_pubkey"
		private const val KEY_USER = "user"
		// Legacy keys retained only so onCreate can delete data written by older builds.
		private const val KEY_PAIRING_TOKEN = "pairing_token"
		private const val KEY_HOST = "host" // legacy direct-route key; scrubbed on startup
		private const val KEY_PIN = "pin"
		private const val KEY_LEGACY_ADDRESS = "oni" + "on"
		private const val KEY_LEGACY_PORT = "port"
		private const val KEY_TRANSPORT = "transport"
		private const val KEY_CLOUDFLARE_URL = "cloudflare_url"
		private const val KEY_CLOUDFLARE_USER = "cloudflare_user"
		private const val KEY_CLOUDFLARE_BEARER = "cloudflare_bearer"
		private const val KEY_RUNG = "rung" // legacy route-ladder key; scrubbed on startup
		private const val KEY_KEEP_LIVE = "keep_live_in_background"
		private const val KEY_UNPAIR_PENDING = "unpair_pending"
		private const val PROBLEM_CHAT_SELECTION_STORAGE = "chat-selection-storage"
		private const val RETRY_MS = 5_000L
		private const val HEARTBEAT_TICKS = 50
		private const val CALENDAR_OBSERVER_DEBOUNCE_MS = 500L
		private const val CONTACT_OBSERVER_DEBOUNCE_MS = 750L
		private const val HEALTH_COLLECTION_INTERVAL_MS = 15 * 60_000L

		@Volatile
		var INSTANCE: DataSyncService? = null
			private set
		private val pairingEpoch = AtomicLong(0)

		fun pairingEpoch(): Long = pairingEpoch.get()

		// --- companion-level state (the activity can read/write this before and
		//     after the service instance exists — no INSTANCE races) -------------

		@Volatile
		var connected: Boolean = false
			private set

		@Volatile
		var lastError: String? = null
			private set

		@Volatile
		var pairedUser: String? = null
			private set

		@Volatile
		var pairedDeviceId: String? = null
			private set

		@Volatile
		private var pendingPairingToken: String? = null

		private val observers = ConcurrentLinkedQueue<(Boolean, String?) -> Unit>()
		/** Process-wide chat events survive service recreation without leaking activities. */
		private val chatAckListeners = ConcurrentLinkedQueue<(ChatWriteAck) -> Unit>()
		private val chatSessionInvalidatedListeners = ConcurrentLinkedQueue<() -> Unit>()
		private val streamListeners = ConcurrentLinkedQueue<(ChatStreamChunk) -> Unit>()
		private val streamEndListeners = ConcurrentLinkedQueue<(ChatStreamEnd) -> Unit>()
		private val mutableConnectionState = MutableStateFlow(ConnectionSnapshot())
		val connectionState: StateFlow<ConnectionSnapshot> = mutableConnectionState.asStateFlow()
		private val mutableDataRevision = MutableStateFlow(0L)
		val dataRevision: StateFlow<Long> = mutableDataRevision.asStateFlow()

		private fun publishDataRevision() {
			mutableDataRevision.value += 1
		}

		fun observe(block: (Boolean, String?) -> Unit) {
			observers += block
			block(connected, lastError)
		}

		fun unobserve(block: (Boolean, String?) -> Unit) {
			observers.remove(block)
		}

		fun onChatAck(block: (ChatWriteAck) -> Unit): () -> Unit {
			chatAckListeners += block
			return { chatAckListeners.remove(block) }
		}

		fun onChatSessionInvalidated(block: () -> Unit): () -> Unit {
			chatSessionInvalidatedListeners += block
			return { chatSessionInvalidatedListeners.remove(block) }
		}

		internal fun notifyChatSessionInvalidated() {
			for (listener in chatSessionInvalidatedListeners) runCatching { listener() }
		}

		internal fun notifyChatAck(ack: ChatWriteAck) {
			for (listener in chatAckListeners) runCatching { listener(ack) }
		}

		fun onStreamChunk(block: (ChatStreamChunk) -> Unit): () -> Unit {
			streamListeners += block
			return { streamListeners.remove(block) }
		}

		fun onStreamEnd(block: (ChatStreamEnd) -> Unit): () -> Unit {
			streamEndListeners += block
			return { streamEndListeners.remove(block) }
		}

		private fun notifyObservers() {
			val (c, e) = connected to lastError
			val service = INSTANCE
			mutableConnectionState.value =
				ConnectionSnapshot(
					connected = c,
					message = e,
					route = service?.endpoint?.routeName,
					lastSyncAt = service?.engine?.lastSyncAt ?: 0,
					user = pairedUser,
				)
			service?.updateForegroundNotification()
			for (o in observers) runCatching { o(c, e) }
		}

		/** A usable pairing has the box key and Cloudflare endpoint. */
		fun hasPairing(context: Context): Boolean {
			val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
			return !p.getBoolean(KEY_UNPAIR_PENDING, false) && p.contains(KEY_BOX_PUBKEY) && endpointFromPrefs(p) != null
		}

		fun hasPendingUnpair(context: Context): Boolean =
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.getBoolean(KEY_UNPAIR_PENDING, false)

		fun keepLiveInBackground(context: Context): Boolean =
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.getBoolean(KEY_KEEP_LIVE, false)

		fun setKeepLiveInBackground(
			context: Context,
			enabled: Boolean,
		): Boolean =
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.edit()
				.putBoolean(KEY_KEEP_LIVE, enabled)
				.commit()

		fun isPairedBox(
			context: Context,
			boxPubkeyB64: String,
		): Boolean {
			val stored = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_BOX_PUBKEY, null) ?: return false
			return runCatching {
				MessageDigest.isEqual(
					android.util.Base64.decode(stored, android.util.Base64.DEFAULT),
					android.util.Base64.decode(boxPubkeyB64, android.util.Base64.DEFAULT),
				)
			}.getOrDefault(false)
		}

		fun savePairing(
			context: Context,
			boxPubkeyB64: String,
			user: String,
			endpoint: BoxEndpoint,
			pairingToken: String? = null,
		): Boolean {
			if (hasPendingUnpair(context)) return false
			val e =
				context
					.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
					.edit()
					.putString(KEY_BOX_PUBKEY, boxPubkeyB64)
					.putString(KEY_USER, user)
					.remove(KEY_HOST)
					.remove(KEY_RUNG)
					.putString(KEY_TRANSPORT, "cloudflare")
					.putString(KEY_CLOUDFLARE_URL, endpoint.wsUrl)
					.putString(KEY_CLOUDFLARE_USER, endpoint.accessUser)
					.putString(KEY_CLOUDFLARE_BEARER, endpoint.bearerToken)
					.remove(KEY_LEGACY_ADDRESS)
					.remove(KEY_LEGACY_PORT)
			e.remove(KEY_PIN)
			e.remove(KEY_PAIRING_TOKEN)
			return commitPairingState(e::commit) {
				if (pairingToken != null) pendingPairingToken = pairingToken
				if (user.isNotBlank()) pairedUser = user
				pairingEpoch.incrementAndGet()
				INSTANCE?.reconfigure()
			}
		}

		/**
		 * Disconnect this installation and erase all local credentials,
		 * mirrored content, drafts, cached reads, and queued mutations.
		 */
		fun beginUnpair(context: Context): Boolean {
			val appContext = context.applicationContext
			val preferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
			if (!preferences.getBoolean(KEY_UNPAIR_PENDING, false) && !preferences.edit().putBoolean(KEY_UNPAIR_PENDING, true).commit()) {
				return false
			}
			pairingEpoch.incrementAndGet()
			AutomationLocalScheduler.cancel(appContext)
			ClaraBackgroundSync.cancel(appContext)
			PhoneContextWork.cancel(appContext)
			INSTANCE?.stopForUnpair()
			appContext.stopService(Intent(appContext, DataSyncService::class.java))
			pendingPairingToken = null
			pairedUser = null
			pairedDeviceId = null
			connected = false
			lastError = null
			mutableConnectionState.value = ConnectionSnapshot()
			mutableDataRevision.value += 1
			ClaraDataNotifications.notifyChanged(appContext)
			for (observer in observers) runCatching { observer(false, null) }
			return true
		}

		fun finishPendingUnpair(context: Context): Boolean {
			val appContext = context.applicationContext
			if (!hasPendingUnpair(appContext)) return true
			return completeUnpairCleanup(
				steps =
					listOf(
						{ BackgroundProblemMonitor.clear(appContext) },
						{ appContext.getSharedPreferences(CHAT_PREFERENCES_NAME, Context.MODE_PRIVATE).edit().clear().commit() },
						{ PhoneNotificationSettings(appContext).clear() },
						{ AccessibilityPolicyStore(appContext).clear() },
						{ PhoneContextAccess.clear(appContext) },
						{ PhoneHealthAccess.clear(appContext) },
						{ PhoneFolderAccess.clear(appContext) },
						{ SensitiveDraftStore.clear(appContext) },
						{ SensitivePayloadCodec.clear(appContext) },
						{ DeviceIdentity.clear(appContext) },
						{
							val database = appContext.getDatabasePath(MirrorDb.NAME)
							!database.exists() || appContext.deleteDatabase(MirrorDb.NAME)
						},
						{ clearDirectory(File(appContext.cacheDir, "clara-downloads")) },
						{ clearDirectory(File(appContext.noBackupFilesDir, LocalUploadStore.DIRECTORY)) },
						{ clearDirectory(File(appContext.cacheDir, LocalUploadStore.DIRECTORY)) },
						{ appContext.getSystemService(NotificationManager::class.java).cancelAll(); true },
					),
				finalize = { appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().commit() },
			)
		}

		fun unpair(context: Context): Boolean {
			if (!beginUnpair(context)) return false
			finishPendingUnpair(context)
			return true
		}

		fun start(context: Context) {
			if (!hasPairing(context)) return
			ClaraBackgroundSync.cancelActive()
			ClaraBackgroundSync.schedule(context)
			context.startForegroundService(Intent(context, DataSyncService::class.java))
		}

		/** Stop the user-visible live channel when Clara leaves the foreground. */
		fun stopLive(context: Context) {
			context.applicationContext.stopService(Intent(context.applicationContext, DataSyncService::class.java))
		}

		internal fun backgroundPairing(context: Context): BackgroundPairing? {
			val p = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
			val encodedKey = p.getString(KEY_BOX_PUBKEY, null) ?: return null
			val key = runCatching { android.util.Base64.decode(encodedKey, android.util.Base64.DEFAULT) }.getOrNull() ?: return null
			if (key.size != 32) return null
			val endpoint = endpointFromPrefs(p) ?: return null
			return BackgroundPairing(p.getString(KEY_USER, null), endpoint)
		}

		internal fun endpointFromPrefs(p: SharedPreferences): BoxEndpoint? {
			if (p.getString(KEY_TRANSPORT, null) != "cloudflare") return null
			val url = p.getString(KEY_CLOUDFLARE_URL, null) ?: return null
			val accessUser = p.getString(KEY_CLOUDFLARE_USER, null) ?: return null
			val bearer = p.getString(KEY_CLOUDFLARE_BEARER, null) ?: return null
			return runCatching { BoxEndpoint(url, accessUser, bearer) }.getOrNull()
		}
	}
}

private val PRIVATE_SESSION_RPC_METHODS = setOf("sessions.private", "sessions.public", "sessions.unlock", "sessions.lock")

internal fun commitPairingState(
	commit: () -> Boolean,
	onCommitted: () -> Unit,
): Boolean {
	if (!runCatching(commit).getOrDefault(false)) return false
	onCommitted()
	return true
}

internal fun completeUnpairCleanup(
	steps: List<() -> Boolean>,
	finalize: () -> Boolean,
): Boolean {
	var complete = true
	for (step in steps) {
		if (!runCatching(step).getOrDefault(false)) complete = false
	}
	return complete && runCatching(finalize).getOrDefault(false)
}

private fun clearDirectory(directory: File): Boolean = !directory.exists() || directory.deleteRecursively()

internal fun deliverChatAckBeforeStream(
	ack: ChatWriteAck,
	notifyAck: (ChatWriteAck) -> Unit,
	subscribe: () -> Unit,
) {
	notifyAck(ack)
	subscribe()
}

/** Keep every blocking pipe operation off Android's main thread, regardless of its caller. */
internal suspend fun <T> performPipeIo(
	dispatcher: CoroutineDispatcher = Dispatchers.IO,
	operation: suspend () -> T,
): T = withContext(dispatcher) { operation() }

/** Retry a side-effect-free Pipe read once when only its response deadline was lost. */
internal suspend fun <T> retryTimedOutPipeRead(operation: suspend () -> T): T =
	try {
		operation()
	} catch (_: TimeoutCancellationException) {
		operation()
	}

internal class PipeHeartbeatPolicy(
	private val intervalTicks: Int,
) {
	init {
		require(intervalTicks > 0)
	}

	private var ticks = 0

	fun onTick(inFlightRequests: Int): Boolean {
		require(inFlightRequests >= 0)
		if (ticks < intervalTicks) ticks += 1
		if (ticks < intervalTicks || inFlightRequests > 0) return false
		ticks = 0
		return true
	}
}

internal fun <T : Any> releaseOwnedConnection(
	attempt: T?,
	active: T?,
	close: (T) -> Unit,
): T? {
	if (attempt != null) runCatching { close(attempt) }
	return if (active === attempt) null else active
}

internal fun authRejectionMessage(
	reason: String?,
	usedPairingToken: Boolean,
): String =
	when (reason) {
		"invalid_pairing_token" -> "Pairing code expired or already used — scan a fresh one"
		"invalid_phone_signature" -> "Phone identity could not be verified — re-pair this phone"
		"registration_failed" -> "Clara could not register this phone — try pairing again"
		"pairing_requires_user_and_pin" -> "Pairing was not completed — scan a fresh Clara code"
		else ->
			if (usedPairingToken) {
				"Clara rejected the pairing code — refresh it and scan again"
			} else {
				"Clara rejected this phone — re-pair it from the Connect screen"
			}
	}

internal fun liveNotificationText(
	connected: Boolean,
	error: String?,
): String =
	when {
		connected -> "Private connection active"
		error == null -> "Connecting privately"
		else -> "Private connection unavailable — retrying"
	}

data class ConnectionSnapshot(
	val connected: Boolean = false,
	val message: String? = null,
	val route: String? = null,
	val lastSyncAt: Long = 0,
	val user: String? = null,
)
