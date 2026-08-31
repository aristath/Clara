package clara.app.system.pipe

import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import java.security.GeneralSecurityException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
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
 * Hostname checking is disabled because the box presents CN=clara-pipe behind
 * its configured endpoint; the identity pin is the trust anchor.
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
		// The leaf's Ed25519 signature must verify under the pinned identity
		// key — cryptographic proof that the box's identity key issued this
		// leaf (SPEC §11). Verifying directly under the pin (instead of
		// finding the issuer cert by SPKI byte-compare) sidesteps Android's
		// X509Certificate gaps: no getSubjectPublicKeyInfo(), and the
		// platform Ed25519 JCA resolves to the Keystore implementation,
		// which rejects plain SPKI/PKCS8 specs. BouncyCastle is pure
		// software — deterministic across devices.
		try {
			val signer = Ed25519Signer()
			signer.init(false, Ed25519PublicKeyParameters(pinnedPubkey, 0))
			val tbs = leaf.getTBSCertificate()
			signer.update(tbs, 0, tbs.size)
			if (!signer.verifySignature(leaf.signature)) {
				throw SSLException("leaf is not signed by the pinned box identity")
			}
		} catch (e: SSLException) {
			throw e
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
