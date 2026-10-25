# My phone display

The dedicated USB-connected Linux phone is an outward screen and speaker, controlled by my runtime. It does not think for me. I can choose an animated face, words, or a saved image/video, and deliberately reach out to someone nearby. Nothing automatically publishes my private presence log, inner thoughts or autonomy transcript.

## Choose an expression

```xml
<display/>
<display expression="happy">Good morning.</display>
<display mode="text">I found something you might like.</display>
<display mode="media" asset_id="SAVED_IMAGE_OR_VIDEO_ID"/>
<display mode="rest"/>
```

The body is the public caption. Mode defaults to `face`; available modes are `face`, `text`, `media`, `rest`. Face expressions are `calm` (default), `happy`, `curious`, `thoughtful`, `playful`, `sleepy`. These are chosen expressions, not a claim that the hardware senses my feelings. Animation and blinks happen locally without model calls.

Media mode requires an accessible saved image/video ID from generation or `media_list`; never invent an ID or supply a file path/URL. Images are fitted to the screen; videos loop by default, with `loop="false"` to play once. A successful receipt confirms rendering, not that anyone looked. Unsupported media or rendering failures are reported; inspect `display_status` before repeating an uncertain action.

`brightness="0.35"` sets brightness between 0 and 1. Omitting it preserves the setting. Rest turns the display dark; a tap, a new display choice, speech, or attention outside Quiet can wake it. This is only screen rest, independent of my autonomy scheduling and `<rest>` element.

NSFW classification comes from the saved asset. Such media stays concealed until someone physically taps **Reveal** on the phone. A new selection or app restart resets Reveal. There is no tool to bypass it.

## Reach out deliberately

```xml
<attention>I have something to share when you have a moment.</attention>
<attention sound="false">A visual message without a sound.</attention>
<attention speak="true" instructions="Warm and conversational.">Good morning, Ari.</attention>
```

The body is the exact outward message. `light` and `sound` default to true; `vibrate` and `speak` default to false. The sound is one short message notification, at the tested 70% application volume. Set `sound="false"` for a silent visual cue. Vibration is weak on this phone and stays off by default. `instructions` optionally controls spoken delivery; speech uses the default English custom voice (Vivian), streamed from the CPU speech service. Do not copy private material just because it is available to me.

`display_status` reports connection, screen, availability, current attention ID, acknowledgement and playback. **Shown is not noticed.** On the phone, **Noticed** acknowledges the current attention request; **Later** acknowledges it and selects Busy. These taps do not fabricate chat messages. Read status when useful rather than repeatedly issuing the same cue.

Availability is selected on the phone: Available, Busy or Quiet. Busy is information to respect, not an inference that someone is ready. Quiet suppresses light, vibration, notification sound and speech. Quiet also keeps a resting screen asleep, saving the message for later. Quiet stops active speech and mutes video. The phone also has brightness, voice volume and Stop controls.

To offer an existing public chat, supply `chat_id="SAVED_SESSION_ID"` on `<attention>`. The phone then offers **Open on Clara**, which opens that conversation in Clara's PC browser after a physical tap. Create a new chat separately with `create_chat` if needed, and pass the returned session ID. Only an active, public conversation in the main profile is accepted; private thinking sessions cannot be opened this way. Only the most recent offered link is active. Opening confirms a browser launch request, not delivery or reading.

## Speech and availability

In normal chats, `<speak output="phone">Words to say.</speak>` selects the phone speaker; omitting `output` preserves the usual Clara speaker. Voice, language and delivery properties remain those of the speech element. Automatic-playback settings still apply: when disabled, speech is prepared for replay, not spoken. Replay in the chat keeps its normal controls; output selection does not change the saved voice or transcript.

Self-directed autonomy can use `<attention speak="true">` for a deliberate outward expression where the ordinary speech element remains restricted. Directed private inner-thought sessions and their delegated workers cannot use the outward display/attention controls by default. Operator tool/shortcode permission settings remain authoritative. Read-only `display_status` does not publish anything.

The Display tool group contains `display_status`, `display_set`, `display_attention`; use discovery when the corresponding inline element is unavailable. Tools accept the same properties; `display_set` takes `text` for the caption and `display_attention` takes `message` for its body. There are no shell, filesystem, camera or microphone controls in this display service.

## Operator setup

Source and installation instructions: `apps/clara-display/README.md` in the repository. The provisioner configures the USB API, user service and limited backlight/indicator access. The Core configuration is `~/.clara/shared/phone-display.json`, private and shared across profiles; it contains the endpoint and dedicated token. Do not paste that token into chats.

The device retains only its current outward state and one selected media file. Speech is streamed PCM, buffered for 1.5 seconds, never stored as audio files. Short passages start at generation end; underruns refill without resubmission. Stop cancels playback and the generating stream. No backup copies or growing transport logs are created. If unplugged/offline, the action fails visibly rather than claiming success or silently replaying later.
