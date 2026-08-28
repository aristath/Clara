pluginManagement {
	repositories {
		mavenCentral()
		gradlePluginPortal()
		google()
	}
}

dependencyResolutionManagement {
	repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
	repositories {
		// Local mirror of the Guardian Project tor-android AAR with its
		// minCompileSdk metadata relaxed 37 -> 36 (no API-37 symbols are
		// used; the SDK repo has no android-37 platform, only 36 + exts).
		maven {
			url = uri("local-maven")
		}
		mavenCentral()
		google()
	}
}

rootProject.name = "clara-app"

include(":core")
include(":system")
include(":ui")
include(":release-smoke")
include(":health-fixture")
