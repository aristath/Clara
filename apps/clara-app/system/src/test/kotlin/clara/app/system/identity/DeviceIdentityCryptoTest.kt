package clara.app.system.identity

import org.bouncycastle.crypto.AsymmetricCipherKeyPair
import org.bouncycastle.crypto.generators.Ed25519KeyPairGenerator
import org.bouncycastle.crypto.params.Ed25519KeyGenerationParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.junit.jupiter.api.Test
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.Security
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * JVM round-trip for the device-identity crypto path (runs headless, no
 * Android): the BouncyCastle low-level Ed25519 generator + the app's
 * canonical encodings must produce keys the PLATFORM KeyFactory accepts —
 *
 *  - raw public key = last 32 bytes of the SPKI DER
 *  - spkiWrap(raw) == a loadable SPKI DER
 *  - PKCS8_PREFIX ‖ seed is a canonical 48-byte PKCS8 the platform
 *    KeyFactory round-trips (the same factories DeviceIdentity.load()
 *    uses on device)
 */
private fun ensureBc() {
	if (Security.getProvider("BC") == null) {
		Security.addProvider(BouncyCastleProvider())
	}
}

class DeviceIdentityCryptoTest {
	private fun spkiWrap(raw: ByteArray): ByteArray = hex("302a300506032b6570032100") + raw

	private val pkcs8Prefix: ByteArray = hex("302e020100300506032b657004220420")

	private fun generate(): AsymmetricCipherKeyPair {
		val gen = Ed25519KeyPairGenerator()
		gen.init(Ed25519KeyGenerationParameters(SecureRandom()))
		return gen.generateKeyPair()
	}

	@Test
	fun `phone auth proof is bound to challenge and public key`() {
		val params = generate()
		val seed = (params.private as Ed25519PrivateKeyParameters).encoded
		val publicKey = (params.public as Ed25519PublicKeyParameters).encoded
		val publicKeyB64 = java.util.Base64.getEncoder().encodeToString(publicKey)
		val signature = PhoneAuth.sign(seed, "fresh-challenge", publicKeyB64)

		fun verifies(challenge: String): Boolean {
			val verifier = Ed25519Signer()
			verifier.init(false, Ed25519PublicKeyParameters(publicKey, 0))
			val message = PhoneAuth.message(challenge, publicKeyB64)
			verifier.update(message, 0, message.size)
			return verifier.verifySignature(signature)
		}

		assertTrue(verifies("fresh-challenge"))
		assertTrue(!verifies("replayed-challenge"))
	}

	@Test
	fun `bc eddsa jca factory round-trips the same der`() {
		// The production path (DeviceIdentity) builds keys through the BC JCA
		// provider's "EdDSA" KeyFactory — pin that it accepts the exact DER
		// encodings the app writes (and the platform factory produced above).
		ensureBc()
		val params = generate()
		val seed = (params.private as Ed25519PrivateKeyParameters).encoded
		val rawPub = (params.public as Ed25519PublicKeyParameters).encoded

		val bcFactory = KeyFactory.getInstance("EdDSA", "BC")
		val pub = bcFactory.generatePublic(X509EncodedKeySpec(spkiWrap(rawPub)))
		assertContentEquals(spkiWrap(rawPub), pub.encoded)

		val pkcs8 = pkcs8Prefix + seed
		val priv = bcFactory.generatePrivate(PKCS8EncodedKeySpec(pkcs8))
		assertContentEquals(pkcs8, priv.encoded)

		// Cross-check: platform and BC must agree on the SPKI for the same key.
		val platformFactory = KeyFactory.getInstance("Ed25519")
		val platformPub = platformFactory.generatePublic(X509EncodedKeySpec(spkiWrap(rawPub)))
		assertContentEquals(platformPub.encoded, pub.encoded)
	}

	@Test
	fun `bc low-level ed25519 round-trips through platform factories`() {
		val params = generate()
		val seed = (params.private as Ed25519PrivateKeyParameters).encoded
		val rawPub = (params.public as Ed25519PublicKeyParameters).encoded
		assertEquals(32, seed.size)
		assertEquals(32, rawPub.size)

		val keyFactory = KeyFactory.getInstance("Ed25519")

		// Public: raw 32 bytes wrapped in SPKI must load, and re-encoding
		// must reproduce the same SPKI (the identity's self-description).
		val spki = spkiWrap(rawPub)
		assertEquals(44, spki.size, "Ed25519 SPKI DER is 44 bytes")
		val pub = keyFactory.generatePublic(X509EncodedKeySpec(spki))
		assertContentEquals(spki, pub.encoded)

		// Private: canonical PKCS8 (16-byte prefix + seed) must be exactly
		// 48 bytes and round-trip through the platform factory.
		val pkcs8 = pkcs8Prefix + seed
		assertEquals(48, pkcs8.size, "Ed25519 PKCS8 DER is 48 bytes")
		val priv = keyFactory.generatePrivate(PKCS8EncodedKeySpec(pkcs8))
		// JDK names it "EdDSA", Android "Ed25519" — both are the same algorithm.
		assertTrue(priv.algorithm == "Ed25519" || priv.algorithm == "EdDSA")
		assertContentEquals(pkcs8, priv.encoded)

		// A second generation must give a different key (fresh randomness).
		val params2 = generate()
		assertTrue(!rawPub.contentEquals((params2.public as Ed25519PublicKeyParameters).encoded), "keypairs must be unique")
	}
}

private fun hex(s: String): ByteArray {
	val out = ByteArray(s.length / 2)
	for (i in out.indices) out[i] = s.substring(i * 2, i * 2 + 2).toInt(16).toByte()
	return out
}
