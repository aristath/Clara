package clara.app.system.pipe

import clara.pipe.core.frames.FrameParser
import clara.pipe.core.frames.encodeFrame
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.BufferedOutputStream
import java.net.Inet6Address
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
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
	/** Local SOCKS5 proxy (the app's own Tor) — required for .onion hosts. */
	socksPort: Int? = null,
	connectTimeoutMs: Int = 8_000,
) : AutoCloseable {
	private val ssl: SSLSocket
	private val out: BufferedOutputStream
	private val input: java.io.InputStream
	private val parser = FrameParser()
	private val pending = ConcurrentHashMap<Long, CompletableDeferred<JsonObject>>()
	private val pendingStreams = ConcurrentHashMap<Long, Channel<JsonObject>>()

	// Type-expectation waiters (FIFO) for reply frames that carry no `req`
	// (hello.ack, auth.ack). The box only echoes `req` on sync.res / write.ack /
	// stream.reject; handshake acks are matched by `t`.
	private class TypeWaiter(
		val types: Set<String>,
		val deferred: CompletableDeferred<JsonObject>,
	)

	private val pendingByType = ConcurrentLinkedQueue<TypeWaiter>()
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
				val plain =
					if (socksPort != null) {
						// Through the app's local Tor. The PLATFORM's SOCKS5
						// client (java.net.Proxy) performs the greeting +
						// CONNECT (domain ATYP — tor resolves the .onion host).
						// Do NOT hand-roll the SOCKS exchange here: wrapping a
						// manually parsed tunnel socket desyncs the stream —
						// a stray 0x00 precedes the TLS ClientHello and the box
						// rejects the record ("wrong version number"). Field-
						// verified 2026-08-24 via box-side strace.
						val s = Socket(Proxy(Proxy.Type.SOCKS, InetSocketAddress("127.0.0.1", socksPort)))
						s.connect(InetSocketAddress.createUnresolved(endpoint.host, endpoint.port), connectTimeoutMs)
						s
					} else {
						val s = Socket()
						s.connect(connectAddressFor(endpoint), connectTimeoutMs)
						s
					}
				val factory = PinnedBoxTrust.sslContext(pinnedBoxPubkey).socketFactory
				val tls = factory.createSocket(plain, endpoint.host, endpoint.port, true) as SSLSocket
				tls.soTimeout = connectTimeoutMs
				tls.startHandshake() // throws if the box identity doesn't match the pin
				tls.soTimeout = 0
				tls
			} catch (e: Exception) {
				throw PipeError("handshake to ${endpoint.host}:${endpoint.port} failed: ${e.message}", e)
			}
		out = BufferedOutputStream(ssl.outputStream, 1 shl 16)
		input = ssl.inputStream
		pump = scope.launch { pumpLoop() }
	}

	/**
	 * .onion hosts must NOT be resolved locally (the local resolver can't see
	 * them) — handed to the SOCKS5 proxy for remote resolution. Plain hosts
	 * resolve locally as before.
	 */
	private fun connectAddressFor(endpoint: BoxEndpoint): InetSocketAddress =
		if (endpoint.host.startsWith("[")) {
			InetSocketAddress(Inet6Address.getByName(endpoint.host.removeSurrounding("[", "]")), endpoint.port)
		} else {
			InetSocketAddress(endpoint.host, endpoint.port)
		}

	/**
	 * Send a frame and suspend until its reply. Replies are matched by `req`
	 * (echoes the request seq) when the box provides one; [expectTypes] covers
	 * reply frames without `req` (hello.ack, auth.ack, …) — matched FIFO by `t`.
	 */
	suspend fun request(
		frame: JsonObject,
		timeoutMs: Long = 30_000,
		expectTypes: Set<String>? = null,
	): JsonObject {
		val seq = seqCounter.incrementAndGet()
		val toSend =
			buildJsonObject {
				frame.forEach { (k, v) -> put(k, v) }
				put("seq", JsonPrimitive(seq))
			}
		val deferred = CompletableDeferred<JsonObject>()
		pending[seq] = deferred
		val waiter = expectTypes?.let { TypeWaiter(it, deferred) }
		if (waiter != null) pendingByType.add(waiter)
		try {
			synchronized(out) {
				out.write(encodeFrame(toSend))
				out.flush()
			}
			return withTimeout(timeoutMs) { deferred.await() }
		} finally {
			pending.remove(seq)
			if (waiter != null) pendingByType.remove(waiter)
		}
	}

	/**
	 * Consume every response correlated to one file.get. The two-frame channel
	 * deliberately backpressures the socket pump, so a slow disk cannot turn a
	 * large download into an in-memory queue. Cancelling the consumer sends a
	 * best-effort file.cancel to stop the box-side read stream.
	 */
	suspend fun collectFile(
		frame: JsonObject,
		timeoutMs: Long = 45_000,
		onFrame: suspend (JsonObject) -> Unit,
	) {
		val seq = seqCounter.incrementAndGet()
		val channel = Channel<JsonObject>(capacity = 2)
		pendingStreams[seq] = channel
		var terminal = false
		try {
			writeWithSeq(frame, seq)
			while (true) {
				val response = withTimeout(timeoutMs) { channel.receive() }
				val type = (response["t"] as? JsonPrimitive)?.content
				if (type != "file.chunk" && type != "file.reject") {
					throw PipeError("unexpected file response: ${type ?: "missing type"}")
				}
				val isFinal = (response["final"] as? JsonPrimitive)?.content == "true"
				if (type == "file.reject" || isFinal) terminal = true
				onFrame(response)
				if (type == "file.reject") {
					val reason = (response["reason"] as? JsonPrimitive)?.content ?: "file rejected"
					throw PipeError(reason)
				}
				if (isFinal) return
			}
		} finally {
			pendingStreams.remove(seq, channel)
			channel.close()
			if (!terminal && isOpen) {
				runCatching {
					sendFrame(
						buildJsonObject {
							put("t", "file.cancel")
							put("targetReq", seq)
						},
					)
				}
			}
		}
	}

	/**
	 * Fire-and-forget send (no reply expected — e.g. stream.sub, whose
	 * responses are push frames). A reply carrying this seq (e.g. a
	 * stream.reject) is dropped by the dispatcher.
	 */
	fun sendFrame(frame: JsonObject) {
		val seq = seqCounter.incrementAndGet()
		writeWithSeq(frame, seq)
	}

	private fun writeWithSeq(
		frame: JsonObject,
		seq: Long,
	) {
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
			putJsonObject("client") {
				put("name", "clara-android")
				put("version", "1")
			}
		}

	fun auth(
		phonePubkey: String,
		signature: String,
		user: String? = null,
		pin: String? = null,
		pairingToken: String? = null,
		label: String? = null,
	): JsonObject =
		buildJsonObject {
			put("t", "auth")
			put("phonePubkey", phonePubkey)
			put("signature", signature)
			if (user != null) put("user", user)
			if (pin != null) put("pin", pin)
			if (pairingToken != null) put("pairingToken", pairingToken)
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

	fun rpc(
		method: String,
		params: JsonObject = JsonObject(emptyMap()),
	): JsonObject =
		buildJsonObject {
			put("t", "rpc.req")
			put("method", method)
			put("params", params)
		}

	fun streamSub(sessionId: String): JsonObject =
		buildJsonObject {
			put("t", "stream.sub")
			put("sessionId", sessionId)
		}

	fun fileGet(
		source: String,
		key: String,
		offset: Long,
	): JsonObject =
		buildJsonObject {
			put("t", "file.get")
			put("source", source)
			if (source == "asset") put("assetId", key) else put("path", key)
			put("offset", offset)
		}

	fun ping(): JsonObject = buildJsonObject { put("t", "ping") }

	// --- read pump -----------------------------------------------------------

	private suspend fun pumpLoop() {
		val buf = ByteArray(1 shl 16)
		try {
			while (!closed.get()) {
				val n = input.read(buf)
				if (n < 0) break
				for (frame in parser.feed(buf.copyOfRange(0, n))) {
					val obj = frame.payload
					dispatch(obj)
				}
			}
		} catch (t: Throwable) {
			if (!closed.get()) {
				connectionDied(t.message ?: "read error", t)
				return
			}
		}
		if (!closed.get()) {
			connectionDied("connection closed", PipeError("connection closed"))
		}
	}

	private fun connectionDied(
		reason: String,
		cause: Throwable,
	) {
		if (!closed.compareAndSet(false, true)) return
		failPending(cause)
		runCatching { ssl.close() }
		onClosed(reason)
	}

	/**
	 * Dispatch one received frame: `req`-correlated replies first (sync.res,
	 * write.ack, stream.reject), then type-expectation waiters (hello.ack,
	 * auth.ack), then pushes (stream.chunk, stream.end, pong).
	 */
	private suspend fun dispatch(obj: JsonObject) {
		val req = (obj["req"] as? JsonPrimitive)?.content?.toLongOrNull()
		if (req != null) {
			val stream = pendingStreams[req]
			if (stream != null) {
				try {
					stream.send(obj)
				} catch (_: ClosedSendChannelException) {
					// The consumer cancelled after dispatch selected its channel.
				}
				return
			}
			val waiter = pending.remove(req)
			if (waiter != null) {
				waiter.complete(obj)
				return
			}
			// A fire-and-forget request may still receive a correlated reject
			// (notably stream.sub). If no request is awaiting it, route it as a
			// push so the app can settle its live state and recover by sync.
			onPush(obj)
			return
		}
		val t = (obj["t"] as? JsonPrimitive)?.content
		if (t != null && pendingByType.isNotEmpty()) {
			// FIFO: the first waiter that expects this `t` gets the frame; the
			// rest are re-queued in order (single-threaded pump — safe).
			val rest = ArrayDeque<TypeWaiter>()
			var matched: TypeWaiter? = null
			while (pendingByType.isNotEmpty()) {
				val w = pendingByType.poll() ?: break
				if (matched == null && t in w.types) matched = w else rest.addLast(w)
			}
			rest.forEach { pendingByType.add(it) }
			matched?.let { waiter ->
				waiter.deferred.complete(obj)
				return
			}
		}
		onPush(obj)
	}

	private fun failPending(cause: Throwable) {
		for ((_, d) in pending) d.completeExceptionally(cause)
		pending.clear()
		for (w in pendingByType) w.deferred.completeExceptionally(cause)
		pendingByType.clear()
		for ((_, channel) in pendingStreams) channel.close(cause)
		pendingStreams.clear()
	}

	override fun close() {
		if (closed.compareAndSet(false, true)) {
			failPending(PipeError("connection closed"))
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
