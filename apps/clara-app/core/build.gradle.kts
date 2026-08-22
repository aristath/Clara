plugins {
	alias(libs.plugins.kotlin.jvm)
	alias(libs.plugins.kotlinx.serialization)
}

kotlin {
	jvmToolchain(21)
}

dependencies {
	implementation(libs.kotlinx.serialization.json)
	implementation(libs.kotlinx.coroutines.core)

	testImplementation(kotlin("test"))
	testImplementation(libs.junit.jupiter)
	testImplementation(libs.kotlinx.coroutines.test)
}

tasks.test {
	useJUnitPlatform()
	// The frozen protocol vectors live in the monorepo (packages/clara-pipe).
	// Tests walk up from the working dir to find them; override for CI.
	val vectorsDir = System.getenv("CLARA_VECTORS_DIR")
	if (vectorsDir != null) systemProperty("clara.vectors.dir", vectorsDir)
}
