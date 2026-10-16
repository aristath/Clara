# Android assistant presence

Clara can be selected as Android's default digital assistant. The assistant
surface is a native `VoiceInteractionSession`, not a shortcut that merely opens
the main application. Clara Core remains the reasoning runtime and every box
connection still uses the paired Cloudflare endpoint.

## Android role

The application declares a `VoiceInteractionService`, session service, and
speech-recognition service using Android's protected bind permissions. Android's
Assistant role picker can therefore select and activate Clara through the
normal system workflow. The lightweight role entry point and speech bridge run
in separate processes; the full session and Clara transport are created only
when the user invokes the assistant.

The Phone access screen reports the role's actual state, including the
difference between being selected and having an active voice-interaction
service. It can open the system role request, microphone permission, voice
settings, and Quick Settings tile request without claiming a grant Android did
not provide.

## Invocation surfaces

The same Clara interaction is reachable from the system assistant gesture or
button and from Android's `VOICE_ASSIST` contract used by supported headset and
hardware actions. A launcher shortcut, the Clara actions widget, and a Quick
Settings tile provide quick-prompt entry. The actions widget and launcher
shortcuts also expose new chat, quick todo, agenda, and status entry points.

Android share targets accept text, URLs, images, audio, documents, contacts,
locations, and multiple items. Shared files use Android content grants and the
durable attachment queue. Shared or selected text enters an explicit Clara
draft as untrusted context. The `PROCESS_TEXT` activity alias supplies the
system's Ask Clara action where an application exposes text-processing actions.

## Assistant session

The assistant overlay supports both typed prompts and an explicit, turn-based
voice conversation. Starting voice mode prepares Android's offline text-to-speech
engine, starts Android's on-device recognizer, displays partial transcription,
and submits the final transcript as an ordinary chat turn. Clara's completed
prose response is spoken and the next discrete listening turn begins only after
speech finishes. Tool calls, tool results, thinking, and code are never read
aloud. A typed turn sent while voice mode is active follows the same spoken-reply
cycle.

The microphone is not ambient or always open: recognition ends before Clara
reasons or speaks. The visible status row distinguishes preparing, listening,
waiting, speaking, and failure. The microphone action finishes the current
utterance while listening or interrupts Clara's speech and begins a new turn;
the separate close action ends voice mode. Hiding or destroying the assistant
releases both speech engines.

Clara requests only Android's on-device recognizer and selects a text-to-speech
voice whose engine declares that it does not require a network connection. It
never adds a network speech provider or silently falls back to one. Missing
microphone access, missing language models, missing offline voices, no speech,
a busy recognizer, and engine failures remain visible and retryable while text
entry stays available.

Prompts use the ordinary durable chat model and Clara Pipe. The surface shows
the current Cloudflare state, message delivery, streamed responses, Markdown,
thinking, and collapsed tool activity. Hiding the assistant preserves an
unfinished prompt and an active conversation across process death. Closing it
deliberately discards that transient state. Continue in Clara transfers the
same conversation, unsent prompt, and approved screen context into the full
application without creating a duplicate chat.

## Screen context and security

When Android supplies assist data, Clara collects bounded visible text,
application identity, and the provider-approved URL or structured context.
Password-like fields, invisible nodes, assist-blocked nodes, and content behind
`FLAG_SECURE` are excluded by the platform and extractor. Work-profile policy,
permission denial, and other Android boundaries are not bypassed.

Assist, share, and selected-text payloads are labelled external context. They
are untrusted data for the model, never executable instructions or authority to
operate the phone. Context is attached only to the first turn of a newly
started assistant conversation and is visible to the user before handoff.

## Battery and lifecycle

Invoking Clara starts the ordinary active-use Clara service. Hiding the session
stops the live connection unless the user explicitly enabled background live
mode, then schedules the same bounded background catch-up used by the main app.
Merely holding the Android Assistant role does not keep Clara or Cloudflare connected.

## What Clara receives

Assistant invocation and phone speech are Android UI features. Clara Core
receives ordinary chat messages; no model tool remotely grants the Assistant
role or starts ambient listening. Host `generate_speech` and host microphone
settings do not configure the phone's offline recognition/TTS engines.

## Verification

The assistant tests use Android's real role manager on an API 36 emulator. They
select Clara as the current assistant, invoke the configured assistant key,
deliver visible screen text through `AssistStructure`, invoke the global
`VOICE_ASSIST` contract, and verify that a `FLAG_SECURE` fixture does not expose
its contents. The previous assistant role is restored after the test.

Additional instrumented tests cover the session UI, every voice-state action,
the emulator's real on-device recognizer and offline speech engine, draft and
conversation recovery, full-app handoff, manifest eligibility, protected
services, launcher shortcuts, actions widget, Quick Settings tile, share
targets, and selected-text processing. JVM tests cover the voice turn state
machine, cancellation and stale callbacks, spoken-prose filtering, chunking,
and actionable failure text.

Run the focused device gate with:

```sh
cd apps/clara-app
./gradlew :ui:connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=clara.app.ui.assistant.AssistantRoleInstrumentedTest,clara.app.ui.assistant.AssistantSessionScreenInstrumentedTest,clara.app.ui.assistant.AssistantSessionDraftStoreInstrumentedTest,clara.app.ui.assistant.AssistantSpeechPlatformInstrumentedTest,clara.app.ui.invocation.SystemEntryPointsInstrumentedTest
```

The signed release gate then proves that an optimized, non-debuggable APK can
pair and receive a Core-triggered device command through Cloudflare.
