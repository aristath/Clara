package clara.app.system.pipe

import clara.pipe.core.frames.FrameParser
import clara.pipe.core.frames.encodeFrame
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.AfterAll
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestInstance
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket

/**
 * End-to-end transport test: the REAL [PipeConnector] dial path —
 * platform SOCKS5 proxy → pinned-identity TLS → CLP1 frames — against
 * in-process doubles that mirror the production topology:
 *
 *   phone ──SOCKS5──▶ (tor) ──▶ box:4100 (TLS, leaf + identity-CA chain)
 *
 * The SOCKS5 double speaks the exact exchange real tor performs
 * (verified byte-for-byte against the live box's tor, 2026-08-24):
 * greeting reply `05 00`, CONNECT reply `05 00 00 01 00 00 00 00 00 00`,
 * then a raw byte pipe to the target. The TLS server serves the committed
 * test identity (Ed25519 CA + P-256 leaf issued by it — the box's real
 * cert model, SPEC §11) and the connector pins the CA's raw public key.
 *
 * Regression gate for the 2026-08-24 field failure: a hand-rolled SOCKS
 * tunnel wrapped via `createSocket(tunnel, …)` leaked a stray 0x00 before
 * the TLS ClientHello and the box rejected the record. The platform
 * `java.net.Proxy(Type.SOCKS)` path is what is under test here.
 */
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class PipeConnectorE2eTest {
	private val pins =
		run {
			val pinB64 =
				javaClass
					.classLoader
					.getResource("pipe-e2e/pin-b64.txt")!!
					.readText()
					.trim()
			Base64.getDecoder().decode(pinB64)
		}

	private lateinit var scope: CoroutineScope
	private lateinit var tlsServer: SSLServerSocket
	private lateinit var socksServer: ServerSocket
	private var tlsPort = 0
	private var socksPort = 0
	private var fileCancelTarget = CompletableDeferred<Long>()

	@BeforeAll
	fun startServers() {
		scope = CoroutineScope(Dispatchers.IO + SupervisorJob())

		// In-process "box": TLS server on the test identity chain.
		tlsServer =
			tlsContext()
				.serverSocketFactory
				.createServerSocket(0) as SSLServerSocket
		tlsPort = tlsServer.localPort
		spawn("e2e-tls-accept") {
			while (!tlsServer.isClosed) {
				val client =
					try {
						tlsServer.accept()
					} catch (_: Exception) {
						break
					}
				spawn("e2e-tls-client") {
					try {
						servePipeClient(client)
					} catch (e: Exception) {
						System.err.println("[tls-srv] client err: $e")
					}
				}
			}
		}

		// In-process "tor": SOCKS5 CONNECT forwarder.
		socksServer = ServerSocket(0)
		socksPort = socksServer.localPort
		spawn("e2e-socks-accept") {
			while (!socksServer.isClosed) {
				val client =
					try {
						socksServer.accept()
					} catch (_: Exception) {
						break
					}
				spawn("e2e-socks-client") {
					try {
						serveSocks(client)
					} catch (e: Exception) {
						System.err.println("[socks] err: $e")
					}
				}
			}
		}
	}

	@AfterAll
	fun stopServers() {
		runCatching { tlsServer.close() }
		runCatching { socksServer.close() }
		scope.cancel()
	}

	/**
	 * The full production dial path: platform SOCKS5 → TLS (pin-verified)
	 * → hello.ack / pong over CLP1.
	 */
	@Test
	fun `dial via socks proxy completes pinned tls and hello`() =
		runBlocking {
			val ep = BoxEndpoint("pipe.test", tlsPort, BoxEndpoint.Rung.DIRECT_V4)
			val conn = PipeConnector(scope, ep, pins, socksPort = socksPort)
			val hello =
				conn.request(
					conn.hello("phone"),
					timeoutMs = 10_000,
					expectTypes = setOf("hello.ack", "hello.reject"),
				)
			assertEquals("hello.ack", hello["t"]!!.jsonPrimitive.content)
			assertEquals("test-auth-challenge", hello["authChallenge"]!!.jsonPrimitive.content)
			val ping = conn.request(conn.ping(), timeoutMs = 10_000, expectTypes = setOf("pong"))
			assertEquals("pong", ping["t"]!!.jsonPrimitive.content)
			conn.close()
		}

	@Test
	fun `file replies stream by request and cancellation reaches the box`() =
		runBlocking {
			val ep = BoxEndpoint("pipe.test", tlsPort, BoxEndpoint.Rung.DIRECT_V4)
			val conn = PipeConnector(scope, ep, pins, socksPort = socksPort)
			conn.request(conn.hello(), expectTypes = setOf("hello.ack"))
			val parts = mutableListOf<ByteArray>()
			conn.collectFile(conn.fileGet("workspace", "download.bin", 0)) { frame ->
				val data = frame["data"]?.jsonPrimitive?.content.orEmpty()
				if (data.isNotEmpty()) parts += Base64.getDecoder().decode(data)
			}
			assertEquals("file-through-pipe", parts.fold(ByteArray(0)) { all, part -> all + part }.decodeToString())

			fileCancelTarget = CompletableDeferred()
			val cancelled =
				runCatching {
					conn.collectFile(conn.fileGet("workspace", "cancel.bin", 0)) {
						throw CancellationException("screen left")
					}
				}.exceptionOrNull()
			assertTrue(cancelled is CancellationException)
			assertTrue(withTimeout(10_000) { fileCancelTarget.await() } > 0)
			conn.close()
		}

	/** A wrong pin must fail the handshake (never connect unverified). */
	@Test
	fun `wrong pin fails the handshake`() {
		val wrongPin = ByteArray(32) { 0x7E }
		val ep = BoxEndpoint("pipe.test", tlsPort, BoxEndpoint.Rung.DIRECT_V4)
		val e =
			assertThrows(PipeConnector.PipeError::class.java) {
				PipeConnector(scope, ep, wrongPin, socksPort = socksPort)
			}
		assertTrue(e.message!!.contains("handshake"))
	}

	@Test
	fun `remote eof closes connector and wakes lifecycle owner`() =
		runBlocking {
			val ep = BoxEndpoint("pipe.test", tlsPort, BoxEndpoint.Rung.DIRECT_V4)
			val conn = PipeConnector(scope, ep, pins, socksPort = socksPort)
			val closed = CompletableDeferred<String>()
			conn.onClosed = { reason -> closed.complete(reason) }
			conn.sendFrame(buildJsonObject { put("t", "close.test") })

			assertEquals("connection closed", withTimeout(10_000) { closed.await() })
			assertFalse(conn.isOpen)
		}

	/**
	 * LIVE-BOX e2e (opt-in — CI-safe): dials the real box onion through a
	 * real local Tor SOCKS port with the real box identity pin.
	 *
	 * Run: CLARA_E2E_BOX=1 CLARA_E2E_SOCKS=127.0.0.1:9151 \
	 *   CLARA_E2E_ONION=<onion>:4100 CLARA_E2E_PIN=<box pub b64> \
	 *   gradle :system:test
	 */
	@Test
	@EnabledIfEnvironmentVariable(named = "CLARA_E2E_BOX", matches = "1")
	fun `live box dial via real tor onion`() {
		val (socksHost, socksPortStr) = System.getenv("CLARA_E2E_SOCKS")!!.split(":")
		val pin = Base64.getDecoder().decode(System.getenv("CLARA_E2E_PIN")!!)
		val (onion, pipePortStr) = System.getenv("CLARA_E2E_ONION")!!.split(":")
		runBlocking {
			val ep = BoxEndpoint(onion, pipePortStr.toInt(), BoxEndpoint.Rung.TOR)
			val conn = PipeConnector(scope, ep, pin, socksPort = socksPortStr.toInt())
			val hello =
				conn.request(
					conn.hello("phone"),
					timeoutMs = 20_000,
					expectTypes = setOf("hello.ack", "hello.reject"),
				)
			assertEquals("hello.ack", hello["t"]!!.jsonPrimitive.content)
			conn.close()
		}
	}

	// --- in-process doubles ----------------------------------------------------

	/**
	 * Minimal SOCKS5 CONNECT forwarder — the exact exchange real tor
	 * performs (greeting reply `05 00`; CONNECT reply atyp=1 / 0.0.0.0:0;
	 * raw pipe to the target). Accepts ATYP 1 (ipv4) and 3 (domain — what
	 * the JVM sends for the unresolvable "pipe.test", same as .onion).
	 */
	private fun serveSocks(client: Socket) {
		val in_ = client.getInputStream()
		val out = client.getOutputStream()
		// greeting: VER NMETHODS METHODS[0..NMETHODS-1] — read the FULL
		// method list (the JVM sends `05 02 00 02`: no-auth + GSS-API).
		val ver = in_.read()
		check(ver == 0x05) { "socks: not v5" }
		val nmethods = in_.read()
		repeat(nmethods) { in_.read() }
		out.write(byteArrayOf(0x05, 0x00))
		out.flush()
		// CONNECT request
		val head = readN(in_, 4)
		check(head[0].toInt() == 0x05 && head[1].toInt() == 0x01) { "socks: not CONNECT" }
		val atyp = head[3].toInt() and 0xff
		when (atyp) {
			0x03 -> {
				val dlen = in_.read()
				if (dlen > 0) readN(in_, dlen) // domain — tor would resolve; the double doesn't
			}

			0x01 -> {
				readN(in_, 4)
			}

			else -> {
				error("socks: atyp $atyp")
			}
		}
		val portBytes = readN(in_, 2)
		val port = (portBytes[0].toInt() and 0xff) shl 8 or (portBytes[1].toInt() and 0xff)
		out.write(byteArrayOf(0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0))
		out.flush()
		val target =
			try {
				Socket().also { it.connect(InetSocketAddress("127.0.0.1", port), 5_000) }
			} catch (e: Exception) {
				out.write(byteArrayOf(0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0))
				out.flush()
				client.close()
				return
			}
		pipeBoth(target, client)
	}

	/** One accepted pipe connection: read CLP1 frames, answer hello/ping. */
	private fun servePipeClient(client: Socket) {
		val in_ = client.getInputStream()
		val out = client.getOutputStream()
		val parser = FrameParser()
		val buf = ByteArray(1 shl 14)
		var responseSeq = 0
		fun reply(payload: kotlinx.serialization.json.JsonObject) {
			responseSeq += 1
			val stamped = buildJsonObject {
				payload.forEach { (key, value) -> put(key, value) }
				put("seq", responseSeq)
			}
			out.write(encodeFrame(stamped))
			out.flush()
		}
		while (true) {
			val n = in_.read(buf)
			if (n < 0) break
			for (frame in parser.feed(buf.copyOfRange(0, n))) {
				val obj = frame.payload
				val t = obj["t"]!!.jsonPrimitive.content
				val seq = obj["seq"]
				if (t == "close.test") {
					client.close()
					return
				}
				when (t) {
					"hello" -> reply(buildJsonObject { put("t", "hello.ack"); put("authChallenge", "test-auth-challenge") })
					// pong carries no req; the client matches it by type.
					"ping" -> reply(buildJsonObject { put("t", "pong") })
					"file.get" -> {
						val requestSeq = seq!!.jsonPrimitive.content.toLong()
						val path = obj["path"]!!.jsonPrimitive.content
						val bytes = "file-through-pipe".toByteArray()
						reply(
							buildJsonObject {
								put("t", "file.chunk"); put("req", requestSeq); put("source", "workspace"); put("path", path)
								put("offset", 0); put("data", Base64.getEncoder().encodeToString(bytes.copyOfRange(0, 5)))
							},
						)
						if (path != "cancel.bin") {
							reply(
								buildJsonObject {
									put("t", "file.chunk"); put("req", requestSeq); put("source", "workspace"); put("path", path)
									put("offset", 5); put("data", Base64.getEncoder().encodeToString(bytes.copyOfRange(5, bytes.size)))
								},
							)
							reply(
								buildJsonObject {
									put("t", "file.chunk"); put("req", requestSeq); put("source", "workspace"); put("path", path)
									put("offset", bytes.size); put("data", ""); put("final", true)
								},
							)
						}
					}
					"file.cancel" -> fileCancelTarget.complete(obj["targetReq"]!!.jsonPrimitive.content.toLong())
				}
			}
		}
		runCatching { client.close() }
	}

	/** TLS context serving the test identity chain (leaf + CA) — SPEC §11. */
	private fun tlsContext(): SSLContext {
		val cf = CertificateFactory.getInstance("X509")
		val leaf = cf.generateCertificate(res("pipe-e2e/leaf.pem")) as X509Certificate
		val ca = cf.generateCertificate(res("pipe-e2e/ca.pem")) as X509Certificate
		val key: PrivateKey =
			KeyFactory
				.getInstance("EC")
				.generatePrivate(PKCS8EncodedKeySpec(pemToBytes("pipe-e2e/leaf-key.pem")))
		val ks = KeyStore.getInstance("PKCS12")
		ks.load(null)
		ks.setKeyEntry("leaf", key, CharArray(0), arrayOf(leaf, ca))
		val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
		kmf.init(ks, CharArray(0))
		val ctx = SSLContext.getInstance("TLS")
		ctx.init(kmf.keyManagers, null, null)
		return ctx
	}

	/** Bidirectional byte pipe until both sides EOF. */
	private fun pipeBoth(
		a: Socket,
		b: Socket,
	) {
		val t1 = spawn { pump(a, b) }
		val t2 = spawn { pump(b, a) }
		t1.join()
		t2.join()
		runCatching { a.close() }
		runCatching { b.close() }
	}

	private fun pump(
		from: Socket,
		to: Socket,
	) {
		try {
			val in_ = from.getInputStream()
			val out = to.getOutputStream()
			val buf = ByteArray(1 shl 14)
			while (true) {
				val n = in_.read(buf)
				if (n < 0) break
				out.write(buf, 0, n)
				out.flush()
			}
		} catch (e: Exception) {
		}
		runCatching { to.shutdownOutput() }
	}

	private fun readN(
		in_: InputStream,
		n: Int,
	): ByteArray {
		val b = ByteArray(n)
		var off = 0
		while (off < n) {
			val r = in_.read(b, off, n - off)
			if (r < 0) break
			off += r
		}
		return b
	}

	private fun res(path: String): InputStream =
		checkNotNull(javaClass.classLoader.getResourceAsStream(path)) { "missing test resource $path" }

	private fun pemToBytes(path: String): ByteArray {
		val text = res(path).bufferedReader().readText()
		return Base64.getDecoder().decode(text.lines().filter { it.isNotBlank() && !it.startsWith("-----") }.joinToString(""))
	}

	private fun spawn(
		name: String? = null,
		block: () -> Unit,
	): Thread =
		Thread(block, name ?: "e2e-worker").also {
			it.isDaemon = true
			it.start()
		}
}
