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
) : AutoCloseable {
	private val ssl: SSLSocket
	private val out: BufferedOutputStream
	private val input: java.io.InputStream
	private val parser = FrameParser()
	private val pending = ConcurrentHashMap<Long, CompletableDeferred<JsonObject>>()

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
						// Through the app's local Tor: SOCKS5 CONNECT with
						// ATYP=domain, so tor resolves the (unresolvable
						// locally) .onion hostname.
						val tunnel = Socket()
						tunnel.connect(InetSocketAddress("127.0.0.1", socksPort), 10_000)
						tunnel.soTimeout = 15_000
						socks5Connect(tunnel, endpoint.host, endpoint.port)
						tunnel
					} else {
						val s = Socket()
						s.connect(connectAddressFor(endpoint), 20_000)
						s
					}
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

	/** Minimal SOCKS5 CONNECT (no auth) through the app's local Tor. */
	private fun socks5Connect(
		tunnel: Socket,
		host: String,
		port: Int,
	) {
		val in_ = tunnel.getInputStream()
		val out = tunnel.getOutputStream()
		out.write(byteArrayOf(0x05, 0x01, 0x00)) // SOCKS5, method: no auth
		out.flush()
		val greet = ByteArray(2)
		if (readFully(in_, greet) != 2 || greet[0].toInt() != 0x05 || greet[1].toInt() != 0x00) {
			throw PipeError("socks5 greeting failed")
		}
		val name = host.toByteArray(Charsets.US_ASCII)
		if (name.size > 255) throw PipeError("onion hostname too long")
		val req = ByteArray(6 + name.size + 2)
		req[0] = 0x05 // SOCKS5
		req[1] = 0x01 // CONNECT
		req[2] = 0x00 // reserved
		req[3] = 0x03 // ATYP: domain name (tor does the DNS)
		req[4] = name.size.toByte()
		name.copyInto(req, 5)
		req[5 + name.size] = (port ushr 8).toByte()
		req[5 + name.size + 1] = port.toByte()
		out.write(req)
		out.flush()
		val head = ByteArray(4)
		if (readFully(in_, head) != 4 || head[0].toInt() != 0x05 || head[1].toInt() != 0x00) {
			throw PipeError("socks5 connect rejected: code ${head[1].toInt()}")
		}
		// Drain the bound address the reply carries (atyp-dependent length).
		val atyp = head[3].toInt()
		val addrLen =
			when (atyp) {
				0x01 -> {
					4
				}

				// ipv4
				0x04 -> {
					16
				}

				// ipv6
				else -> {
					if (atyp != 0x03) throw PipeError("socks5 reply: unexpected atyp $atyp")
					val dlen = in_.read()
					if (dlen < 0) throw PipeError("socks5 reply: short")
					dlen
				}
			}
		val rest = ByteArray(addrLen + 2)
		readFully(in_, rest)
	}

	private fun readFully(
		in_: java.io.InputStream,
		buf: ByteArray,
	): Int {
		var off = 0
		while (off < buf.size) {
			val n = in_.read(buf, off, buf.size - off)
			if (n < 0) return off
			off += n
		}
		return off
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
		pairingToken: String? = null,
		label: String? = null,
	): JsonObject =
		buildJsonObject {
			put("t", "auth")
			put("phonePubkey", phonePubkey)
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
					dispatch(obj)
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

	/**
	 * Dispatch one received frame: `req`-correlated replies first (sync.res,
	 * write.ack, stream.reject), then type-expectation waiters (hello.ack,
	 * auth.ack), then pushes (stream.chunk, stream.end, pong).
	 */
	private fun dispatch(obj: JsonObject) {
		val req = (obj["req"] as? JsonPrimitive)?.content?.toLongOrNull()
		if (req != null) {
			pending.remove(req)?.complete(obj)
			return
		}
		val t = (obj["t"] as? JsonPrimitive)?.content
		if (t != null && pendingByType.isNotEmpty()) {
			// FIFO: the first waiter that expects this `t` gets the frame; the
			// rest are re-queued in order (single-threaded pump — safe).
			val rest = ArrayDeque<TypeWaiter>()
			var matched: TypeWaiter? = null
			while (pendingByType.isNotEmpty()) {
				val w = pendingByType.poll()
				if (matched == null && t in w.types) matched = w else rest.addLast(w)
			}
			rest.forEach { pendingByType.add(it) }
			if (matched != null) {
				matched.deferred.complete(obj)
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
