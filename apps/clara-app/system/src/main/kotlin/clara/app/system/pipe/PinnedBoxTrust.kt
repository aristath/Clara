package clara.app.system.pipe

import java.security.GeneralSecurityException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

/**
 * TLS trust anchored on the BOX's device identity, not on a CA.
 * The box presents a self-signed cert whose Ed25519 public key IS its
 * device identity (raw key = last 32 bytes of the SPKI DER); the phone
 * pinned that key at pairing.
 *
 * Chain validation = "this leaf, nothing more"; hostname checking is
 * disabled (the box may present CN=clara-pipe on LAN, an onion name, or a
 * stale name — the pin is the trust).
 */
class PinnedBoxTrust(
	private val pinnedPubkey: ByteArray,
) : X509TrustManager {
	@Suppress("TooGenericExceptionCaught")
	override fun checkServerTrusted(
		chain: Array<out X509Certificate>,
		authType: String,
	) {
		if (chain.isEmpty()) throw SSLException("empty chain")
		val leaf = chain[0]
		val der = leaf.publicKey.encoded
		if (der == null || der.size < 32) throw SSLException("box cert public key too short")
		val raw = der.copyOfRange(der.size - 32, der.size)
		if (!raw.contentEquals(pinnedPubkey)) {
			throw SSLException("box identity mismatch — the pinned key does not match the presented cert")
		}
		// Self-signed check: issuer DN == subject DN (we only accept the leaf itself)
		if (!leaf.issuerX500Principal.equals(leaf.subjectX500Principal)) {
			throw SSLException("box cert is not self-signed")
		}
	}

	override fun checkClientTrusted(
		chain: Array<out X509Certificate>,
		authType: String,
	): Unit = throw SSLException("no client certs")

	override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

	companion object {
		fun sslContext(pinned: ByteArray): SSLContext {
			val ctx = SSLContext.getInstance("TLS")
			ctx.init(null, arrayOf(PinnedBoxTrust(pinned)), null)
			return ctx
		}

		/** Parse a PEM self-signed cert and check it against the pinned key. */
		fun certMatchesPinned(
			certPem: String,
			pinned: ByteArray,
		): Boolean {
			val cert =
				CertificateFactory
					.getInstance("X.509")
					.generateCertificate(certPem.byteInputStream()) as X509Certificate
			return try {
				PinnedBoxTrust(pinned).checkServerTrusted(arrayOf(cert), "ANY")
				true
			} catch (_: GeneralSecurityException) {
				false
			} catch (_: SSLException) {
				false
			}
		}
	}
}
