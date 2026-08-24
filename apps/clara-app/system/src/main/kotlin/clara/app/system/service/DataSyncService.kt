package clara.app.system.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.SharedPreferences
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import androidx.localbroadcastmanager.content.LocalBroadcastManager
import clara.app.system.identity.DeviceIdentity
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.pipe.PipeConnector
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.SyncEngine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.torproject.jni.TorService
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * The phone's always-on sync heart: a dataSync foreground service with a
 * persistent notification. Owns the PipeConnector + SyncEngine lifecycle.
 *
 * v0 dialing: a single configured endpoint (LAN for the M4 gate); the rung
 * ladder (v6 → v4/UPnP → Tor) is layered on in M5.
 *
 * Handshake (frozen protocol):
 *   hello {role:"phone"} → hello.ack
 *   auth {phonePubkey[, user, pin] | {phonePubkey, pairingToken}} → auth.ack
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

	/** chat.send acks: the acked session id. */
	private val chatAckListeners = ConcurrentLinkedQueue<(String) -> Unit>()

	/** stream.chunk events: (sessionId, event). */
	private val streamListeners = ConcurrentLinkedQueue<(String, kotlinx.serialization.json.JsonObject) -> Unit>()

	/** stream.end: (sessionId). */
	private val streamEndListeners = ConcurrentLinkedQueue<(String) -> Unit>()

	@Volatile
	private var endpoint: BoxEndpoint? = null

	@Volatile
	private var dialing: Job? = null

	@Volatile
	private var activeConn: PipeConnector? = null

	// --- Tor (the phone's own client — the global door) -------------------------

	private var torService: TorService? = null

	@Volatile
	private var torSocksPort: Int? = null

	@Volatile
	private var torAlive: Boolean = false

	private var torPoll: Job? = null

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
		if (torService != null) return
		try {
			bindService(Intent(this, TorService::class.java), torConnection, Context.BIND_AUTO_CREATE)
		} catch (e: Exception) {
			Log.w(TAG, "bind TorService failed", e)
		}
	}

	private fun registerTorErrorReceiver() {
		LocalBroadcastManager
			.getInstance(this)
			.registerReceiver(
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
				},
				android.content.IntentFilter(TorService.ACTION_ERROR),
			)
	}

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onCreate() {
		super.onCreate()
		identity = DeviceIdentity(this)
		db = MirrorDb(this)
		engine = SyncEngine(scope, db)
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
		startForegroundDataSync()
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
			// Resume a saved pairing (app relaunch, service restart). The dial
			// target is the saved onion (pairings without one predate Tor —
			// hasPairing() treats them as absent; the user re-scans).
			val p = prefs()
			val savedOnion = p.getString(KEY_ONION, null)
			if (savedOnion != null) {
				setEndpoint(savedOnion, p.getInt(KEY_PORT, DEFAULT_PORT), "tor")
			}
		}
		return START_STICKY
	}

	override fun onDestroy() {
		dialing?.cancel()
		torPoll?.cancel()
		try {
			unbindService(torConnection)
		} catch (_: Exception) {
			// not bound
		}
		activeConn?.close()
		engine.stop()
		scope.cancel()
		if (INSTANCE == this) INSTANCE = null
		super.onDestroy()
	}

	private fun wireEngine() {
		engine.onSynced = { notifyObservers() }
		engine.onWriteAcked = { idemKey, ref ->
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
	 * saved pairing and re-dial. No-op when the FGS is (re)starting — its
	 * [onStartCommand] already dials from the endpoint extras.
	 */
	fun reconfigure() {
		val p = prefs()
		val savedOnion = p.getString(KEY_ONION, null)
		if (savedOnion != null) {
			engine.stop()
			engine = SyncEngine(scope, db)
			wireEngine()
			setEndpoint(savedOnion, p.getInt(KEY_PORT, DEFAULT_PORT), "tor")
		}
	}

	fun setEndpoint(
		host: String,
		port: Int,
		rung: String,
	) {
		endpoint =
			BoxEndpoint(
				host = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host,
				port = port,
				rung =
					when (rung) {
						"v6" -> BoxEndpoint.Rung.DIRECT_V6
						"v4" -> BoxEndpoint.Rung.DIRECT_V4
						"tor" -> BoxEndpoint.Rung.TOR
						else -> BoxEndpoint.Rung.LAN_V4
					},
			)
		dial()
	}

	/** Retry loop: connect → hello → auth. Runs until the scope is cancelled. */
	private fun dial() {
		dialing?.cancel()
		val ep = endpoint ?: return
		dialing =
			scope.launch {
				while (isActive) {
					activeConn?.close()
					// The dial target is the onion — the local Tor client must be
					// up first (socksPort is null until its first circuit builds).
					val socks = torSocksPort
					if (socks == null) {
						lastError = if (torAlive) "Starting Tor…" else "Tor unavailable — check network"
						connected = false
						notifyObservers()
						delay(1_500)
						continue
					}
					try {
						val conn =
							PipeConnector(
								scope,
								ep,
								android.util.Base64.decode(prefs().getString(KEY_BOX_PUBKEY, "") ?: "", android.util.Base64.NO_WRAP),
								socksPort = socks,
							)
						activeConn = conn
						conn.onPush = { frame -> routePush(frame) }
						engine.adopt(conn, ep)
						val phone = identity.publicKeyBase64
						val hello = conn.request(conn.hello("phone"), timeoutMs = 20_000, expectTypes = setOf("hello.ack", "hello.reject"))
						val t = (hello["t"] as? JsonPrimitive)?.content
						if (t != "hello.ack") {
							lastError = "hello rejected: $hello"
							conn.close()
							delay(RETRY_MS)
							continue
						}
						val qrToken = prefs().getString(KEY_PAIRING_TOKEN, null)
						val authFrame =
							if (qrToken != null) {
								// Scan-and-pair: the one-time token proves the web
								// session; the box derives the user (no PIN).
								conn.auth(phone, pairingToken = qrToken, label = android.os.Build.MODEL)
							} else {
								conn.auth(phone, user = pairedUser, pin = pendingPin, label = android.os.Build.MODEL)
							}
						val auth = conn.request(authFrame, timeoutMs = 20_000, expectTypes = setOf("auth.ack", "hello.reject"))
						val authT = (auth["t"] as? JsonPrimitive)?.content
						if (authT != "auth.ack") {
							val reason = (auth["reason"] as? JsonPrimitive)?.content
							if (qrToken != null && reason == "invalid_pairing_token") {
								// The code was used or expired: retrying can't fix it —
								// stop dialing and ask the user to scan a fresh QR.
								prefs().edit().remove(KEY_PAIRING_TOKEN).apply()
								lastError = "Pairing code expired or already used — scan a fresh one"
								connected = false
								conn.close()
								notifyObservers()
								break
							}
							lastError = "auth failed: $auth"
							connected = false
							conn.close()
							delay(RETRY_MS)
							continue
						}
						// Auth OK: the box tells us the bound user (authoritative
						// for QR pairing) — persist it and consume one-time secrets.
						val authUser = (auth["user"] as? JsonPrimitive)?.content
						if (authUser != null) {
							pairedUser = authUser
							prefs().edit().putString(KEY_USER, authUser).apply()
						}
						if (qrToken != null) {
							prefs().edit().remove(KEY_PAIRING_TOKEN).apply()
						}
						pendingPin = null // device is registered — the pubkey suffices
						pairedDeviceId = auth["deviceId"]?.toString()
						connected = true
						lastError = null
						notifyObservers()
						// Connected: the engine's cycle loop now drives sync.
						// Wait for the connection to die, then re-dial.
						awaitClosed(conn)
						connected = false
						lastError = "pipe closed — reconnecting"
						notifyObservers()
					} catch (t: Throwable) {
						lastError = t.message ?: "dial failed"
						connected = false
						notifyObservers()
						delay(RETRY_MS)
					}
				}
			}
	}

	private suspend fun awaitClosed(conn: PipeConnector) {
		while (conn.isOpen) delay(500)
	}

	// --- chat (app-facing) ------------------------------------------------------

	/** Enqueue a chat.send; the box acks with the session id (auto-created if new). */
	fun sendChat(
		content: String,
		sessionId: String?,
	): Boolean {
		val payload =
			buildJsonObject {
				put("content", content)
				if (sessionId != null) put("sessionId", sessionId)
			}
		val key = "chat-${UUID.randomUUID()}"
		return db.enqueueOutbox("chat.send", payload, key).also {
			if (it) engine.nudge()
		}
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

	fun onChatAck(block: (sessionId: String) -> Unit) {
		chatAckListeners += block
	}

	fun onStreamChunk(block: (sessionId: String, event: kotlinx.serialization.json.JsonObject) -> Unit) {
		streamListeners += block
	}

	fun onStreamEnd(block: (sessionId: String) -> Unit) {
		streamEndListeners += block
	}

	private fun notifyChatAcks(sessionId: String) {
		for (l in chatAckListeners) runCatching { l(sessionId) }
	}

	private fun prefs(): SharedPreferences = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

	// --- foreground notification --------------------------------------------------

	private fun startForegroundDataSync() {
		val nm = getSystemService(NotificationManager::class.java)
		if (nm.getNotificationChannel(CHANNEL) == null) {
			nm.createNotificationChannel(NotificationChannel(CHANNEL, "Clara sync", NotificationManager.IMPORTANCE_LOW))
		}
		val notification: Notification =
			androidx.core.app.NotificationCompat
				.Builder(this, CHANNEL)
				.setContentTitle("Clara")
				.setContentText(if (connected) "Connected" else (lastError ?: "Syncing"))
				.setSmallIcon(android.R.drawable.presence_online)
				.setOngoing(true)
				.build()
		startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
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
		private const val KEY_PAIRING_TOKEN = "pairing_token"
		private const val KEY_HOST = "host"
		private const val KEY_ONION = "onion"
		private const val KEY_PORT = "port"
		private const val KEY_RUNG = "rung"
		private const val KEY_CHAT_SESSION = "chat_session"
		private const val RETRY_MS = 5_000L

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

		private val observers = ConcurrentLinkedQueue<(Boolean, String?) -> Unit>()

		fun observe(block: (Boolean, String?) -> Unit) {
			observers += block
			block(connected, lastError)
		}

		fun unobserve(block: (Boolean, String?) -> Unit) {
			observers.remove(block)
		}

		private fun notifyObservers() {
			val (c, e) = connected to lastError
			for (o in observers) runCatching { o(c, e) }
		}

		/** A usable pairing has the box key AND an onion (the dial target). */
		fun hasPairing(context: Context): Boolean {
			val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
			return p.contains(KEY_BOX_PUBKEY) && p.contains(KEY_ONION)
		}

		/**
		 * Persist the pairing — called from the activity BEFORE the FGS
		 * exists, so it must not touch [INSTANCE]. The dial loop reads the
		 * box key + one-time token out of these prefs at auth time.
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
			if (pairingToken != null) e.putString(KEY_PAIRING_TOKEN, pairingToken) else e.remove(KEY_PAIRING_TOKEN)
			e.apply()
		}

		fun start(
			context: Context,
			host: String? = null,
			port: Int = DEFAULT_PORT,
			rung: String = "lan",
		) {
			val i = Intent(context, DataSyncService::class.java)
			if (host != null) {
				i.putExtra(EXTRA_ENDPOINT_HOST, host)
				i.putExtra(EXTRA_ENDPOINT_PORT, port)
				i.putExtra(EXTRA_ENDPOINT_RUNG, rung)
			}
			context.startForegroundService(i)
		}
	}
}
