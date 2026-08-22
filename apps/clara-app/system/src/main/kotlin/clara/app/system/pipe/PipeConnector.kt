package clara.app.system.pipe

import clara.pipe.core.frames.FrameParser
import clara.pipe.core.frames.encodeFrame
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.BufferedOutputStream
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLSocket

/**
 * One live pipe connection to the box: pinned-identity TLS + CLP1 frames.
 *
 * Wire protocol (frozen — see SPEC.md + src/lib/server/edge/pipe-server.ts):
 * frames carry `t` (type) and a numeric `seq`; responses echo the request's
 * seq as `req`. Push frames (stream.chunk, stream.end, pong) have no `req`.
 *
 * The read pump runs on [scope]; [request] sends a frame and suspends until
 * the matching reply. Push frames arrive via [onPush].
 */
class PipeConnector(
	private val scope: CoroutineScope,
	val endpoint: BoxEndpoint,
	pinnedBoxPubkey: ByteArray,
) : AutoCloseable {
	private val ssl: SSLSocket
	private val out: BufferedOutputStream
	private val input: java.io.InputStream
	private val parser = FrameParser()
	private val pending = ConcurrentHashMap<Long, CompletableDeferred<JsonObject>>()
	private val closed = AtomicBoolean(false)
	private val seqCounter = AtomicLong(0)

	@Volatile
	private var pump: Job? = null

	/** True while the socket is open (the dial loop waits on this). */
	val isOpen: Boolean
		get() = !closed.get()

	/** Push frames (stream.chunk, stream.end, pong, unsolicited rejects). */
	var onPush: (JsonObject) -> Unit = {}

	/** Invoked once when the connection dies (EOF, TLS error, close). */
	var onClosed: (String) -> Unit = {}

	init {
		ssl =
			try {
				val plain = Socket()
				plain.connect(addressFor(endpoint), 10_000)
				val factory = PinnedBoxTrust.sslContext(pinnedBoxPubkey).socketFactory
				val tls = factory.createSocket(plain, endpoint.host, endpoint.port, true) as SSLSocket
				tls.startHandshake() // throws if the box identity doesn't match the pin
				tls
			} catch (e: Exception) {
				throw PipeError("handshake to ${endpoint.host}:${endpoint.port} failed: ${e.message}", e)
			}
		out = BufferedOutputStream(ssl.outputStream, 1 shl 16)
		input = ssl.inputStream
		pump = scope.launch { pumpLoop() }
	}

	private fun addressFor(endpoint: BoxEndpoint): InetSocketAddress =
		if (endpoint.host.startsWith("[")) {
			InetSocketAddress(Inet6Address.getByName(endpoint.host.removeSurrounding("[", "]")), endpoint.port)
		} else {
			InetSocketAddress(endpoint.host, endpoint.port)
		}

	/** Send a frame and suspend until the reply whose `req` matches its `seq`. */
	suspend fun request(
		frame: JsonObject,
		timeoutMs: Long = 30_000,
	): JsonObject {
		val seq = seqCounter.incrementAndGet()
		val toSend =
			buildJsonObject {
				frame.forEach { (k, v) -> put(k, v) }
				put("seq", JsonPrimitive(seq))
			}
		val deferred = CompletableDeferred<JsonObject>()
		pending[seq] = deferred
		try {
			synchronized(out) {
				out.write(encodeFrame(toSend))
				out.flush()
			}
			return withTimeout(timeoutMs) { deferred.await() }
		} finally {
			pending.remove(seq)
		}
	}

	/**
	 * Fire-and-forget send (no reply expected — e.g. stream.sub, whose
	 * responses are push frames). A reply carrying this seq (e.g. a
	 * stream.reject) is dropped by the dispatcher.
	 */
	fun sendFrame(frame: JsonObject) {
		val seq = seqCounter.incrementAndGet()
		val toSend =
			buildJsonObject {
				frame.forEach { (k, v) -> put(k, v) }
				put("seq", JsonPrimitive(seq))
			}
		synchronized(out) {
			out.write(encodeFrame(toSend))
			out.flush()
		}
	}

	// --- frame builders (the app-side half of the frozen protocol) ------------

	fun hello(role: String = "phone"): JsonObject =
		buildJsonObject {
			put("t", "hello")
			put("role", role)
		}

	fun auth(
		phonePubkey: String,
		user: String? = null,
		pin: String? = null,
		label: String? = null,
	): JsonObject =
		buildJsonObject {
			put("t", "auth")
			put("phonePubkey", phonePubkey)
			if (user != null) put("user", user)
			if (pin != null) put("pin", pin)
			if (label != null) put("label", label)
		}

	fun syncReq(cursors: JsonObject): JsonObject =
		buildJsonObject {
			put("t", "sync.req")
			put("cursors", cursors)
		}

	fun write(
		op: String,
		payload: JsonObject,
		idemKey: String,
	): JsonObject =
		buildJsonObject {
			put("t", "write")
			put("op", op)
			put("payload", payload)
			put("idemKey", idemKey)
		}

	fun streamSub(sessionId: String): JsonObject =
		buildJsonObject {
			put("t", "stream.sub")
			put("sessionId", sessionId)
		}

	fun ping(): JsonObject = buildJsonObject { put("t", "ping") }

	// --- read pump -----------------------------------------------------------

	private fun pumpLoop() {
		val buf = ByteArray(1 shl 16)
		try {
			while (!closed.get()) {
				val n = input.read(buf)
				if (n < 0) break
				for (frame in parser.feed(buf.copyOfRange(0, n))) {
					val obj = frame.payload
					val req = (obj["req"] as? JsonPrimitive)?.content?.toLongOrNull()
					if (req != null) {
						pending[req]?.complete(obj)
					} else {
						onPush(obj)
					}
				}
			}
		} catch (t: Throwable) {
			if (!closed.get()) {
				failPending(t)
				onClosed(t.message ?: "read error")
				return
			}
		}
		if (!closed.get()) {
			failPending(PipeError("connection closed"))
			onClosed("connection closed")
		}
	}

	private fun failPending(cause: Throwable) {
		for ((_, d) in pending) d.completeExceptionally(cause)
		pending.clear()
	}

	override fun close() {
		if (closed.compareAndSet(false, true)) {
			pump?.cancel()
			try {
				ssl.close()
			} catch (_: Exception) {
			}
		}
	}

	class PipeError(
		message: String,
		cause: Throwable? = null,
	) : RuntimeException(message, cause)
}

@Suppress("unused")
private fun unusedImportsGuard(
	jsonArray: JsonArray?,
	jsonElement: JsonElement?,
	putJsonObject: JsonObject?,
) = Unit
