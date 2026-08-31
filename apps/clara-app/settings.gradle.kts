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
		mavenCentral()
		google()
		maven {
			name = "local-maven"
			url = uri("local-maven")
		}
	}
}

rootProject.name = "clara-app"

include(":core")
include(":system")
include(":ui")
include(":release-smoke")
include(":health-fixture")
