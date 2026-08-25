package clara.app.system.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import androidx.core.content.ContextCompat
import clara.app.system.files.DownloadedFile
import clara.app.system.files.PipeFileTransfer
import clara.app.system.files.PendingUpload
import clara.app.system.files.PipeFileUpload
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.RemoteFile
import clara.app.system.files.UploadResult
import clara.app.system.identity.DeviceIdentity
import clara.app.system.security.SensitiveDraftStore
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.pipe.EndpointLadder
import clara.app.system.pipe.PipeConnector
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.SyncEngine
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.torproject.jni.TorService
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * The phone's live Clara channel: a remoteMessaging foreground service with a
 * persistent notification. Owns the PipeConnector + SyncEngine lifecycle.
 *
 * Handshake:
 *   hello {role:"phone"} → hello.ack
 *   auth {phonePubkey, signature[, user, pin | pairingToken]} → auth.ack
 * First pairing is either the one-time QR token (box derives the user) or
 * user+PIN (manual fallback); afterwards only the pubkey (registry check).
 *
 * Pairing state and connection state live in the COMPANION (static): the
 * activity writes pairing before the service instance exists (FGS start is
 * async) and observes state from the companion, so neither side ever races
 * on [INSTANCE].
 */
class DataSyncService : Service() {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

	lateinit var identity: DeviceIdentity
		private set
	lateinit var db: MirrorDb
		private set
	lateinit var engine: SyncEngine
		private set

	@Volatile
	private var endpoint: BoxEndpoint? = null

	@Volatile
	private var routes: List<BoxEndpoint> = emptyList()

	@Volatile
	private var dialing: Job? = null

	@Volatile
	private var activeConn: PipeConnector? = null
	private val fileTransfer by lazy {
		PipeFileTransfer(File(cacheDir, "clara-downloads")) { remote, offset, onFrame ->
			val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			conn.collectFile(
				conn.fileGet(remote.source.wireName, remote.key, offset),
				onFrame = onFrame,
			)
		}
	}

	// --- Tor (the phone's own client — the global door) -------------------------

	private var torService: TorService? = null

	@Volatile
	private var torSocksPort: Int? = null

	@Volatile
	private var torAlive: Boolean = false

	private var torPoll: Job? = null
	private var torBind: Job? = null
	private val torErrorReceiver =
		object : android.content.BroadcastReceiver() {
			override fun onReceive(
				context: Context?,
				intent: Intent?,
			) {
				if (intent?.action == TorService.ACTION_ERROR) {
					val msg = intent.getStringExtra(Intent.EXTRA_TEXT)
					Log.w(TAG, "tor error: $msg")
				}
			}
		}

	private val torConnection =
		object : ServiceConnection {
			override fun onServiceConnected(
				name: ComponentName,
				service: IBinder,
			) {
				torService = (service as TorService.LocalBinder).service
				torAlive = true
				torPoll?.cancel()
				torPoll =
					scope.launch {
						while (isActive) {
							val port = torService?.getSocksPort() ?: -1
							if (port > 0) {
								torSocksPort = port
								notifyObservers()
							} else {
								delay(500)
							}
						}
					}
			}

			override fun onServiceDisconnected(name: ComponentName) {
				torService = null
				torAlive = false
				torSocksPort = null
			}
		}

	private fun bindTor() {
		if (torService != null || torBind?.isActive == true) return
		torBind =
			scope.launch {
				ClaraBackgroundSync.awaitTorRestartGrace()
				try {
					bindService(Intent(this@DataSyncService, TorService::class.java), torConnection, Context.BIND_AUTO_CREATE)
				} catch (e: Exception) {
					Log.w(TAG, "bind TorService failed", e)
				}
			}
	}

	private fun registerTorErrorReceiver() {
		ContextCompat.registerReceiver(
			this,
			torErrorReceiver,
			android.content.IntentFilter(TorService.ACTION_ERROR),
			ContextCompat.RECEIVER_NOT_EXPORTED,
		)
	}

	override fun onBind(intent: Intent?): IBinder? = null

		override fun onCreate() {
		super.onCreate()
		identity = DeviceIdentity(this)
		db = MirrorDb(this)
		engine = SyncEngine(scope, db)
		// Restore the paired user for manual (LAN) pairings: the auth frame
		// needs it until the box confirms the device (QR pairings derive the
		// user from the token server-side, so they don't need it).
		pairedUser = prefs().getString(KEY_USER, null)
		// Remove credentials written by pre-production builds. Pairing secrets
		// are now memory-only; process death before auth deliberately requires a
		// fresh QR/PIN instead of leaving a reusable bearer secret at rest.
		prefs().edit().remove(KEY_PAIRING_TOKEN).remove(KEY_PIN).apply()
		wireEngine()
		bindTor()
		registerTorErrorReceiver()
		INSTANCE = this
	}

	override fun onStartCommand(
		intent: Intent?,
		flags: Int,
		startId: Int,
	): Int {
		startForegroundMessaging()
		val host = intent?.getStringExtra(EXTRA_ENDPOINT_HOST)
		if (host != null) {
			// Fresh pairing (or manual connect): dial the new endpoint.
			setEndpoint(
				host,
				intent.getIntExtra(EXTRA_ENDPOINT_PORT, DEFAULT_PORT),
				intent.getStringExtra(EXTRA_ENDPOINT_RUNG) ?: "lan",
			)
		} else if (connected) {
			// App reopened while already live — don't disturb the connection.
			Unit
		} else if (hasPairing(this)) {
			configureSavedRoutes()
		}
		return if (keepLiveInBackground(this)) START_STICKY else START_NOT_STICKY
	}

	override fun onDestroy() {
		dialing?.cancel()
		torPoll?.cancel()
		torBind?.cancel()
		try {
			unbindService(torConnection)
			ClaraBackgroundSync.noteTorReleased()
		} catch (_: Exception) {
			// not bound
		}
		runCatching { unregisterReceiver(torErrorReceiver) }
		activeConn?.close()
		engine.stop()
		scope.cancel()
		db.close()
		if (INSTANCE == this) INSTANCE = null
		connected = false
		notifyObservers()
		super.onDestroy()
	}

	private fun wireEngine() {
		engine.onSynced = {
			publishDataRevision()
			notifyObservers()
		}
		engine.onWriteAcked = { idemKey, ref ->
			Log.i(TAG, "write acked: $idemKey ref=${ref?.toString() ?: "null"}")
			if (idemKey.startsWith("chat-")) {
				val sid = (ref?.get("sessionId") as? JsonPrimitive)?.content
				if (sid != null) {
					prefs()
						.edit()
						.putString(KEY_CHAT_SESSION, sid)
						.apply()
					// Auto-follow the run's stream, then catch up on the result.
					streamSession(sid)
					notifyChatAcks(sid)
				}
			}
		}
	}

	// --- pairing + endpoint ----------------------------------------------------

	/**
	 * If the service is already running (re-pairing), pick up the freshly
	 * saved pairing and re-dial its complete direct-to-private route ladder.
	 */
	fun reconfigure() {
		configureSavedRoutes()
	}

	private fun configureSavedRoutes() {
		val p = prefs()
		val host = p.getString(KEY_HOST, null) ?: return
		val port = p.getInt(KEY_PORT, DEFAULT_PORT)
		val onion = p.getString(KEY_ONION, null)
		val savedRung = p.getString(KEY_RUNG, "lan") ?: "lan"
		val configured =
			if (onion != null) {
				EndpointLadder.pairing(host, port, onion)
			} else {
				listOf(EndpointLadder.single(host, port, savedRung))
			}
		setRoutes(configured)
	}

	fun setEndpoint(
		host: String,
		port: Int,
		rung: String,
	) {
		setRoutes(listOf(EndpointLadder.single(host, port, rung)))
	}

	private fun setRoutes(newRoutes: List<BoxEndpoint>) {
		require(newRoutes.isNotEmpty()) { "At least one Clara endpoint is required" }
		routes = newRoutes
		endpoint = newRoutes.first()
		dial()
	}

	/** Retry ladder: fastest direct hint first, pinned Tor route last. */
	private fun dial() {
		dialing?.cancel()
		val candidates = routes
		if (candidates.isEmpty()) return
		dialing =
			scope.launch {
				while (isActive) {
					for (ep in candidates) {
						if (!isActive) return@launch
						endpoint = ep
						activeConn?.close()
						var attempt: PipeConnector? = null
					Log.i(TAG, "dialing ${ep.host}:${ep.port} rung=${ep.rung}")
					// TOR rung: the local Tor client must be up first (socksPort
					// is null until its first circuit builds). DIRECT/LAN rungs
					// connect straight to the box — routing a private LAN address
					// through Tor exits can never work.
					val socks =
						if (ep.rung == BoxEndpoint.Rung.TOR) {
							val s = torSocksPort
							if (s == null) {
								lastError = if (torAlive) "Starting Tor…" else "Tor unavailable — check network"
								connected = false
								notifyObservers()
								continue
							}
							s
						} else {
							null
						}
					try {
						val conn =
							PipeConnector(
								scope,
								ep,
								android.util.Base64.decode(prefs().getString(KEY_BOX_PUBKEY, "") ?: "", android.util.Base64.NO_WRAP),
								socksPort = socks,
								connectTimeoutMs = if (ep.rung == BoxEndpoint.Rung.TOR) 30_000 else 5_000,
							)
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
							continue
						}
						val challenge = (hello["authChallenge"] as? JsonPrimitive)?.content
						if (challenge.isNullOrBlank()) {
							lastError = "Box did not provide a secure phone challenge"
							conn.close()
							continue
						}
						val qrToken = pendingPairingToken
						// Pairing secrets live only for this process and are cleared
						// after the first successful possession-proven auth.
						val manualPin = pendingPin
						val signature = identity.signAuthChallenge(challenge)
						val authFrame =
							if (qrToken != null) {
								// Scan-and-pair: the one-time token proves the web
								// session; the box derives the user (no PIN).
								conn.auth(phone, signature, pairingToken = qrToken, label = android.os.Build.MODEL)
							} else {
								conn.auth(phone, signature, user = pairedUser, pin = manualPin, label = android.os.Build.MODEL)
							}
						val auth = conn.request(authFrame, timeoutMs = 20_000, expectTypes = setOf("auth.ack", "auth.reject"))
						val authT = (auth["t"] as? JsonPrimitive)?.content
						if (authT != "auth.ack") {
							val reason = (auth["reason"] as? JsonPrimitive)?.content
							// A reject is permanent for the proof just presented. Never
							// retain or automatically replay a PIN/token, and never expose
							// the raw protocol frame through UI state or notifications.
							pendingPairingToken = null
							pendingPin = null
							Log.w(TAG, "auth rejected: ${reason ?: "unknown"}")
							lastError = authRejectionMessage(reason, qrToken != null, manualPin != null)
							connected = false
							conn.close()
							notifyObservers()
							return@launch
						}
						// Auth OK: the box tells us the bound user (authoritative
						// for QR pairing) — persist it and consume one-time secrets.
						val authUser = (auth["user"] as? JsonPrimitive)?.content
						if (authUser != null) {
							pairedUser = authUser
							prefs().edit().putString(KEY_USER, authUser).apply()
						}
						pendingPairingToken = null
						pendingPin = null
						pairedDeviceId = (auth["deviceId"] as? JsonPrimitive)?.content
						engine.adopt(conn, ep)
						connected = true
						lastError = null
						notifyObservers()
						// Connected: the engine's cycle loop now drives sync.
						// Wait for the connection to die, then re-dial.
						Log.i(TAG, "connected to ${ep.host}:${ep.port} rung=${ep.rung} user=$pairedUser")
						awaitClosed(conn)
						connected = false
						lastError = "pipe closed — reconnecting"
						notifyObservers()
						break
					} catch (t: kotlinx.coroutines.CancellationException) {
						// Dial was superseded (setEndpoint cancelled the loop) —
						// release only this attempt, never a replacement loop's socket.
						activeConn = releaseOwnedConnection(attempt, activeConn) { it.close() }
						throw t
					} catch (t: Throwable) {
						// Full stack in logcat — the UI only shows the message, and
						// field failures (TLS, crypto, dial) are otherwise invisible.
						Log.w(TAG, "dial failed: ${ep.host}:${ep.port} rung=${ep.rung}", t)
						lastError = t.message ?: "dial failed"
						connected = false
						notifyObservers()
						// Continue immediately to the next pinned route.
					}
					}
					delay(if (torSocksPort == null && candidates.any { it.rung == BoxEndpoint.Rung.TOR }) 1_500 else RETRY_MS)
				}
			}
	}

	private suspend fun awaitClosed(conn: PipeConnector) {
		var ticks = 0
		while (conn.isOpen) {
			delay(500)
			ticks += 1
			if (ticks >= HEARTBEAT_TICKS) {
				ticks = 0
				val alive =
					runCatching {
						conn.request(conn.ping(), timeoutMs = 10_000, expectTypes = setOf("pong"))
					}.isSuccess
				if (!alive) conn.close()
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
	): Boolean {
		val payload =
			buildJsonObject {
				put("content", content)
				if (sessionId != null) put("sessionId", sessionId)
				put("temperature", temperature)
				skillId?.takeIf(String::isNotBlank)?.let { put("skillId", it) }
			}
		val key = "chat-${UUID.randomUUID()}"
		return db.enqueueOutbox("chat.send", payload, key).also {
			if (it) engine.nudge()
		}
	}

	/** Queue any Core mutation on the crash-safe idempotent outbox. */
	fun enqueueWrite(
		op: String,
		payload: JsonObject,
		idemKey: String = "app-${UUID.randomUUID()}",
	): Boolean =
		db.enqueueOutbox(op, payload, idemKey).also { queued ->
			if (queued) engine.nudge()
		}

	/** Execute a side-effect-free authenticated read over the live pipe. */
	suspend fun rpc(
		method: String,
		params: JsonObject = JsonObject(emptyMap()),
	): JsonElement =
		performPipeIo {
			val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			val response = conn.request(conn.rpc(method, params), timeoutMs = 45_000)
			if (response["ok"]?.jsonPrimitive?.booleanOrNull != true) {
				val reason = (response["error"] as? JsonPrimitive)?.content ?: "Request failed"
				error(reason)
			}
			(response["result"] ?: JsonNull).also { result -> db.cacheRpc(method, params, result) }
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
		performPipeIo {
			val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			PipeFileUpload(conn).upload(pending, onProgress)
		}

	/** Discard a resumable upload from Core after a deliberate user cancellation. */
	suspend fun cancelUpload(uploadId: String) {
		performPipeIo {
			val conn = engine.connector?.takeIf { it.isOpen } ?: error("Clara is offline")
			PipeFileUpload(conn).cancel(uploadId)
		}
	}

	fun mirrorRows(entity: String): List<JsonObject> =
		db.rows(entity).values.mapNotNull { payload ->
			runCatching { kotlinx.serialization.json.Json.parseToJsonElement(payload) as? JsonObject }.getOrNull()
		}

	/** Subscribe to a session's run stream (fire-and-forget; chunks are push frames). */
	fun streamSession(sessionId: String) {
		val conn = engine.connector ?: return
		if (!conn.isOpen) return
		scope.launch {
			runCatching { conn.sendFrame(conn.streamSub(sessionId)) }
		}
	}

	/** Route pipe push frames (stream.chunk / stream.end). */
	private fun routePush(frame: kotlinx.serialization.json.JsonObject) {
		val t = (frame["t"] as? JsonPrimitive)?.content ?: return
		val sessionId = (frame["sessionId"] as? JsonPrimitive)?.content ?: return
		when (t) {
			"stream.chunk" -> {
				val event = frame["event"] as? kotlinx.serialization.json.JsonObject ?: return
				for (l in streamListeners) runCatching { l(sessionId, event) }
			}

			"stream.end" -> {
				// The final message lands in the next sync — catch up now.
				engine.nudge()
				for (l in streamEndListeners) runCatching { l(sessionId) }
			}

			"stream.reject" -> {
				// No live stream to attach to (run already finished past the replay
				// window, or run_in_progress). The message still arrives via sync
				// catch-up — settle the UI's live bubble and nudge a sync.
				val reason = (frame["reason"] as? JsonPrimitive)?.content ?: "unknown"
				Log.w(TAG, "stream rejected: $reason (session $sessionId)")
				engine.nudge()
				for (l in streamEndListeners) runCatching { l(sessionId) }
			}

			else -> {
				Unit
			} // pong, rejects, etc.
		}
	}

	private fun notifyChatAcks(sessionId: String) {
		for (l in chatAckListeners) runCatching { l(sessionId) }
	}

	private fun prefs(): SharedPreferences = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	private fun stopForUnpair() {
		dialing?.cancel()
		routes = emptyList()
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
				.setContentTitle("Clara")
				.setContentText(liveNotificationText(connected, lastError))
				.setSmallIcon(android.R.drawable.presence_online)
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
		const val DEFAULT_PORT = 4100
		const val EXTRA_ENDPOINT_HOST = "endpoint_host"
		const val EXTRA_ENDPOINT_PORT = "endpoint_port"
		const val EXTRA_ENDPOINT_RUNG = "endpoint_rung"
		private const val PREFS_NAME = "pairing"
		private const val KEY_BOX_PUBKEY = "box_pubkey"
		private const val KEY_USER = "user"
		// Legacy keys retained only so onCreate can delete data written by old
		// builds. New pairing secrets are never persisted.
		private const val KEY_PAIRING_TOKEN = "pairing_token"
		private const val KEY_HOST = "host"
		private const val KEY_PIN = "pin"
		private const val KEY_ONION = "onion"
		private const val KEY_PORT = "port"
		private const val KEY_RUNG = "rung"
		private const val KEY_CHAT_SESSION = "chat_session"
		private const val KEY_KEEP_LIVE = "keep_live_in_background"
		private const val CHAT_PREFS_NAME = "chat"
		private const val RETRY_MS = 5_000L
		private const val HEARTBEAT_TICKS = 50

		@Volatile
		var INSTANCE: DataSyncService? = null
			private set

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

		/** Manual-pairing PIN — held in memory only, never persisted. */
		@Volatile
		var pendingPin: String? = null
			private set

		@Volatile
		private var pendingPairingToken: String? = null

		private val observers = ConcurrentLinkedQueue<(Boolean, String?) -> Unit>()
		/** Process-wide chat events survive service recreation without leaking activities. */
		private val chatAckListeners = ConcurrentLinkedQueue<(String) -> Unit>()
		private val streamListeners = ConcurrentLinkedQueue<(String, kotlinx.serialization.json.JsonObject) -> Unit>()
		private val streamEndListeners = ConcurrentLinkedQueue<(String) -> Unit>()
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

		fun onChatAck(block: (sessionId: String) -> Unit): () -> Unit {
			chatAckListeners += block
			return { chatAckListeners.remove(block) }
		}

		fun onStreamChunk(block: (sessionId: String, event: kotlinx.serialization.json.JsonObject) -> Unit): () -> Unit {
			streamListeners += block
			return { streamListeners.remove(block) }
		}

		fun onStreamEnd(block: (sessionId: String) -> Unit): () -> Unit {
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
					route = service?.endpoint?.rung?.name,
					lastSyncAt = service?.engine?.lastSyncAt ?: 0,
					user = pairedUser,
				)
			service?.updateForegroundNotification()
			for (o in observers) runCatching { o(c, e) }
		}

		/** A usable pairing has the box key AND a dial target (onion or LAN host). */
		fun hasPairing(context: Context): Boolean {
			val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
			return p.contains(KEY_BOX_PUBKEY) && (p.contains(KEY_ONION) || p.contains(KEY_HOST))
		}

		fun keepLiveInBackground(context: Context): Boolean =
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.getBoolean(KEY_KEEP_LIVE, false)

		fun setKeepLiveInBackground(
			context: Context,
			enabled: Boolean,
		) {
			context.applicationContext
				.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
				.edit()
				.putBoolean(KEY_KEEP_LIVE, enabled)
				.apply()
		}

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

		/**
		 * Persist the pairing before a first service start, or atomically replace
		 * its route hints during re-pairing. A live service is then told to read
		 * the fresh values and reconnect without clearing phone-owned state.
		 */
		fun savePairing(
			context: Context,
			boxPubkeyB64: String,
			user: String,
			host: String,
			port: Int,
			rung: String = "lan",
			pin: String? = null,
			pairingToken: String? = null,
			onion: String? = null,
		) {
			if (pin != null) pendingPin = pin
			if (pairingToken != null) pendingPairingToken = pairingToken
			if (user.isNotBlank()) pairedUser = user
			val e =
				context
					.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
					.edit()
					.putString(KEY_BOX_PUBKEY, boxPubkeyB64)
					.putString(KEY_USER, user)
					.putString(KEY_HOST, host)
					.putInt(KEY_PORT, port)
					.putString(KEY_RUNG, rung)
			if (onion != null) e.putString(KEY_ONION, onion) else e.remove(KEY_ONION)
			e.remove(KEY_PIN)
			e.remove(KEY_PAIRING_TOKEN)
			check(e.commit()) { "Could not persist Clara pairing" }
			INSTANCE?.reconfigure()
		}

		/**
		 * Disconnect this installation and erase all local credentials,
		 * mirrored content, drafts, cached reads, and queued mutations.
		 */
		fun unpair(context: Context) {
			val appContext = context.applicationContext
			ClaraBackgroundSync.cancel(appContext)
			INSTANCE?.stopForUnpair()
			appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().commit()
			appContext.getSharedPreferences(CHAT_PREFS_NAME, Context.MODE_PRIVATE).edit().clear().commit()
			DeviceIdentity.clear(appContext)
			SensitiveDraftStore.clear(appContext)
			appContext.deleteDatabase(MirrorDb.NAME)
			File(appContext.cacheDir, "clara-downloads").deleteRecursively()
			File(appContext.cacheDir, LocalUploadStore.DIRECTORY).deleteRecursively()
			appContext.stopService(Intent(appContext, DataSyncService::class.java))
			pendingPin = null
			pendingPairingToken = null
			pairedUser = null
			pairedDeviceId = null
			connected = false
			lastError = null
			mutableConnectionState.value = ConnectionSnapshot()
			mutableDataRevision.value += 1
			for (observer in observers) runCatching { observer(false, null) }
		}

		fun start(
			context: Context,
			host: String? = null,
			port: Int = DEFAULT_PORT,
			rung: String = "lan",
		) {
			ClaraBackgroundSync.cancelActive()
			ClaraBackgroundSync.schedule(context)
			val i = Intent(context, DataSyncService::class.java)
			if (host != null) {
				i.putExtra(EXTRA_ENDPOINT_HOST, host)
				i.putExtra(EXTRA_ENDPOINT_PORT, port)
				i.putExtra(EXTRA_ENDPOINT_RUNG, rung)
			}
			context.startForegroundService(i)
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
			val host = p.getString(KEY_HOST, null).orEmpty()
			val port = p.getInt(KEY_PORT, DEFAULT_PORT)
			val onion = p.getString(KEY_ONION, null)
			val rung = p.getString(KEY_RUNG, "lan") ?: "lan"
			val savedRoutes =
				if (onion != null) EndpointLadder.pairing(host, port, onion) else listOf(EndpointLadder.single(host, port, rung))
			if (savedRoutes.isEmpty()) return null
			return BackgroundPairing(key, p.getString(KEY_USER, null), savedRoutes)
		}
	}
}

/** Keep every blocking pipe operation off Android's main thread, regardless of its caller. */
internal suspend fun <T> performPipeIo(
	dispatcher: CoroutineDispatcher = Dispatchers.IO,
	operation: suspend () -> T,
): T = withContext(dispatcher) { operation() }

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
	usedManualPin: Boolean,
): String =
	when (reason) {
		"invalid_pairing_token" -> "Pairing code expired or already used — scan a fresh one"
		"invalid_credentials" -> "User or PIN was not accepted — check both before trying again"
		"invalid_phone_signature" -> "Phone identity could not be verified — re-pair this phone"
		"registration_failed" -> "Clara could not register this phone — try pairing again"
		"pairing_requires_user_and_pin" ->
			if (usedManualPin) {
				"Manual pairing was not accepted — check the recovery details"
			} else {
				"Pairing was not completed — scan a fresh Clara code or use manual recovery"
			}

		else ->
			if (usedPairingToken) {
				"Clara rejected the pairing code — refresh it and scan again"
			} else {
				"Clara rejected this phone — check the pairing details and try again"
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
