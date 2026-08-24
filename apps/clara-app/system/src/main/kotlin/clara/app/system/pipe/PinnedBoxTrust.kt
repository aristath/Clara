package clara.app.system.pipe

import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.PublicKey
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.X509EncodedKeySpec
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager

/**
 * TLS trust anchored on the BOX's device identity, not on a public CA.
 *
 * Identity-CA model (SPEC §11): the box's Ed25519 device key is the one
 * permanent thing; the pipe serves a P-256 LEAF cert ISSUED BY the
 * identity's self-signed CA (the server can't present the Ed25519 cert
 * itself — Android's client hello offers no `ed25519` signature
 * algorithm, so the handshake would die with "no suitable signature
 * algorithm").
 *
 * Verification: (1) the served chain contains a cert whose SPKI equals
 * the pinned identity (the CA), and (2) the leaf's signature verifies
 * under that key — cryptographic proof of issuance. A forged chain
 * cannot pass.
 *
 * Hostname checking is disabled (the box presents CN=clara-pipe on LAN
 * and behind the onion — the pin is the trust).
 */
class PinnedBoxTrust(
	private val pinnedPubkey: ByteArray,
) : X509TrustManager {
	// Ed25519 SPKI DER = SEQUENCE { SEQUENCE { OID 1.3.101.112 },
	// BIT STRING(0 unused bits) } + the raw 32-byte key.
	private val pinnedSpki: ByteArray = ED25519_SPKI_PREFIX + pinnedPubkey
	private val pinnedKey: PublicKey =
		KeyFactory.getInstance("Ed25519").generatePublic(X509EncodedKeySpec(pinnedSpki))

	@Suppress("TooGenericExceptionCaught")
	override fun checkServerTrusted(
		chain: Array<out X509Certificate>,
		authType: String,
	) {
		if (chain.isEmpty()) throw SSLException("empty chain")
		val leaf = chain[0]
		// (1) The chain must carry the identity CA (SPKI == pinned key).
		// For Ed25519 (OKP) keys, X509Certificate.publicKey.encoded is the
		// SubjectPublicKeyInfo DER — the same bytes the QR's `pk` expands to.
		val issuer =
			chain.firstOrNull { it.publicKey.encoded?.contentEquals(pinnedSpki) == true }
				?: throw SSLException("no cert in the chain matches the pinned box identity")
		// (2) Cryptographic proof the leaf was signed by that key.
		try {
			leaf.verify(issuer.publicKey)
		} catch (e: Exception) {
			throw SSLException("leaf is not signed by the pinned box identity", e)
		}
	}

	override fun checkClientTrusted(
		chain: Array<out X509Certificate>,
		authType: String,
	): Unit = throw SSLException("no client certs")

	override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

	companion object {
		private val ED25519_SPKI_PREFIX: ByteArray =
			byteArrayOf(
				0x30.toByte(),
				0x2A.toByte(),
				0x30.toByte(),
				0x05.toByte(),
				0x06.toByte(),
				0x03.toByte(),
				0x2B.toByte(),
				0x65.toByte(),
				0x70.toByte(),
				0x03.toByte(),
				0x21.toByte(),
				0x00,
			)

		fun sslContext(pinned: ByteArray): SSLContext {
			val ctx = SSLContext.getInstance("TLS")
			ctx.init(null, arrayOf(PinnedBoxTrust(pinned)), null)
			return ctx
		}

		/**
		 * Parse a PEM identity (root CA) cert and check it against the
		 * pinned key. (A bare P-256 leaf does NOT pass — it is not itself
		 * the identity cert; feed it a chain that includes the root.)
		 */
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
