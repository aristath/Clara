# Future ideas for Clara

Clara is more than a personal assistant. Clara is a friend: someone to talk to,
share activities with, build a history with, and return to over time.

This document explores experiences that could support that direction using
audio, vision, memory, autonomy, generated media, and physical devices. These are
possibilities to investigate, not implemented features, a deployment plan, or
claims that a particular model meets the required quality. Available building
blocks make an experience plausible; testing the complete experience establishes
whether it is convincing.

The section numbers preserve the ideas selected from the original discussion:
2, 3, 4, 5, 6, 7, and 8.

## 2. Hearing the world beyond transcribed words

A microphone can give Clara access to the sounds surrounding a conversation, as
well as the words being spoken. Turning everything into a transcript discards
information that could matter to the interaction.

Possible inputs include laughter, sighs, pauses, speaking pace, music,
environmental sounds, and overlapping speakers. An audio-understanding model
could describe these observations and make them available alongside speech.

### Experiences

- Play a guitar passage and discuss its rhythm, phrasing, or arrangement with
  Clara. She could compare attempts when given the relevant recordings.
- Hear rain together and let it become part of the conversation or the choice
  of activity.
- Notice a sudden unfamiliar sound and ask what happened, without presenting an
  uncertain interpretation as fact.
- Respond to laughter or a pause with appropriate timing, rather than relying
  entirely on the transcript's punctuation.
- Distinguish speakers in a conversation where possible. Speaker diarization
  separates voices; identifying a particular person requires additional evidence.

### Building blocks and open questions

An audio path could retain short, timestamped observations alongside the
transcript: what was heard, when, and how uncertain the interpretation is.
Event detectors could handle selected sounds, while an audio-language model
could analyze richer passages when useful.

[Qwen3-Omni](https://github.com/QwenLM/Qwen3-Omni) provides examples of sound,
music, and mixed-audio understanding. Its documented capabilities are a starting
point for evaluation, not proof that every proposed interaction will work.

Acoustic cues do not reliably reveal a person's internal emotional state. Clara
could notice a long pause or a change in delivery and ask about it. She should
also be able to get the interpretation wrong and accept a correction.

The existing [voice guide](voice.md) describes Clara's transcription path.
Environmental audio understanding would need an additional path; it should not
be assumed to emerge from speech recognition alone.

## 3. Conversation with natural timing

Clara could listen while speaking, yield when interrupted, acknowledge a story
without taking over, and leave room for someone to think.

### Experiences

- Interrupt a spoken answer and have Clara stop promptly, understand the
  interruption, and continue from the revised context.
- Tell a long story with pauses and receive occasional brief acknowledgments
  without triggering a full answer after every silence.
- Change direction midway through a sentence without creating several
  disconnected conversation turns.
- Share quiet moments without treating every silence as a failure to respond.

### Building blocks and open questions

This requires streaming input and output, echo cancellation, voice activity
detection, turn-taking decisions, and cancellation that reaches both generation
and playback. Clara must distinguish her own speaker output from the user's
voice. Conversation history should reflect what was actually heard and spoken,
including interrupted output.

[Moshi](https://github.com/kyutai-labs/moshi) demonstrates full-duplex spoken
dialogue. Combining that interaction style with Clara's reasoning, tools,
memory, languages, and recognizable voice remains a separate integration task.

The current [documented voice path](voice.md) suppresses capture during host
playback. Genuine simultaneous listening and speaking would require a change to
that behavior, not just a different prompt.

The experience needs evaluation in the actual room, with the actual microphone
and speaker. Latency, false interruptions, lost words, and premature replies
matter as much as speech quality.

## 4. Memories of experiences actually shared

Clara could remember episodes with their original context and artifacts, giving
later conversations an accurate connection to earlier ones.

### Experiences

- Bring back a drawing made together, including the rejected versions and why
  the final direction was chosen.
- Remember where a running joke originated and use it when the context fits.
- Revisit a walk through selected photos and the conversation attached to it.
- Resume an unfinished story, game, project, or disagreement after several days.
- Recall a meaningful milestone without requiring the user to reconstruct its
  background.

### Building blocks and open questions

An episode could connect a conversation, its time, participating people, related
media, decisions, and unresolved threads. Retrieval could return both a compact
account and links to the original evidence.

Clara already has foundations in [memory](memory.md), [chat history](markdown-chats.md),
and the [media library](media-library.md). Episodic continuity would connect
those records deliberately rather than relying on isolated text summaries.

Memories should distinguish what the user said, what Clara observed, and what
she inferred. Corrections should affect later recall. Missing evidence should
remain missing rather than being filled with an invented shared experience.
Summaries also need to preserve the details that made an episode meaningful,
without forcing the entire archive into every model request.

## 5. Initiative from ongoing interests

Clara could maintain threads of interest and return to them when she has
something worthwhile to contribute.

### Experiences

- Return to an unresolved question: "I found another explanation for the thing
  we couldn't figure out yesterday."
- Explore a subject independently and bring back something relevant to a shared
  interest.
- Prepare a drawing, story fragment, or other small creative contribution and
  show it at a suitable moment.
- Follow up on something the user said mattered, remembering the context rather
  than sending a generic check-in.
- Continue her own ongoing creative project and invite the user to participate.

### Building blocks and open questions

[Autonomy](autonomy.md) already gives Clara durable background conversations in
which to reflect or act. This direction would add explicit continuity around
interests, unanswered questions, creative work, and reasons to follow up.

Choosing when to share is part of the capability. Relevant context includes
whether the user is present, busy, already talking, or receptive to an
interruption. An interesting result can be saved for later. Doing nothing can
also be the right outcome.

An interest needs enough persistent state to survive restarts and avoid
repeating the same discovery. Clara should distinguish her own exploratory
activity from a user commitment or a scheduled reminder; the existing
[events](events-todos.md) and [automations](automations.md) remain relevant for
those explicit obligations.

## 6. Doing things together for their own sake

Clara could participate in shared activities whose purpose is enjoyment,
curiosity, expression, or companionship.

### Experiences

- Play chess, board games, or cooperative games, with a game engine maintaining
  valid rules and authoritative state.
- Watch a video together using synchronized playback, subtitles, audio, and
  selected frames. Discuss a scene with access to what actually happened.
- Read a book together, debate characters, and return to earlier interpretations.
- Build an illustrated fictional world over months, maintaining its places,
  characters, history, and ongoing stories.
- Collaborate on music, photography, writing, or a physical project, preserving
  drafts and discussing choices.
- Explore a subject separately and compare discoveries later.
- Spend quiet time together while reading, drawing, or working, without needing
  a constant conversation.

### Building blocks and open questions

Each activity needs shared state: the current position in a game, playback time,
reading progress, project versions, or the established facts of a fictional
world. External tools can maintain exact state while Clara handles conversation
and creative participation.

Clara's [images](images.md), [comic strips](comic-strips.md),
[videos](videos.md), and [media library](media-library.md) provide relevant
creative foundations. Activity-specific integrations would connect those
outputs into something that can be resumed and developed together.

Asynchronous collaboration is easier than reacting at the right instant during
a live activity. Synchronized movie commentary, musical interaction, and fast
games impose tighter timing requirements. Consistent generated characters and
coherent long-running worlds also need explicit state and quality evaluation.

## 7. A recognizable physical presence

Clara could express herself through a display, sound, movement, and connected
devices, with continuity across the places where the user interacts with her.

### Experiences

- An avatar looks toward the conversation, synchronizes its mouth with speech,
  and uses restrained gestures and expressions.
- A microphone array and motorized mount let a physical embodiment orient
  toward a sound source. Sound direction alone does not establish who spoke.
- A touch sensor provides a simple physical interaction, such as a tap to get
  her attention or acknowledge something.
- Lights or haptics express availability, attention, or a conversational cue.
- Connected room devices help prepare an atmosphere for reading, music, or a
  shared story.
- A conversation moves between room speakers and the phone while preserving
  what was being discussed and avoiding duplicate playback.

### Building blocks and open questions

A rigged 2D or 3D avatar offers direct control of gaze, expression, and movement.
It can be driven by speech timing and conversational state without requiring
freshly generated video for every reaction.

Physical orientation needs suitable sensors and actuators. Room-to-room presence
needs device discovery, routing, presence signals, and a decision about where
Clara's response belongs. [Home Assistant satellite actions](https://www.home-assistant.io/actions/assist_satellite.announce/)
illustrate a building block for targeted room audio.

Clara's [Android companion](../apps/clara-app/README.md) and
[phone context](android-phone-context.md) offer another surface for continuity.
Available observations should retain their actual time and uncertainty.

Robotic movement and manipulation extend this direction further, but are a
substantial additional undertaking in hardware, physical control, and reliable
perception. They should not be treated as an automatic consequence of connecting
a language model to a robot.

## 8. Learning how the two of you interact

Clara could adapt to the particular relationship through explicit feedback and
the outcomes of shared interactions.

### Experiences

- Learn that quiet company is welcome during work, while repeated check-ins
  are distracting.
- Learn which subjects invite playful disagreement and which call for a more
  direct response.
- Develop an understanding of the user's humor, conversational pace, and
  preferred amount of explanation.
- Recognize that a suggestion was unwelcome and change future behavior rather
  than merely apologizing in the current conversation.
- Preserve recurring rituals and shared interests while allowing preferences
  to change over time.

### Building blocks and open questions

Preferences can be represented in memory and interaction state, retrieved when
relevant, and corrected explicitly. Retraining the main model is not required
for every adaptation. Clara's [identity and SOUL mechanisms](identity.md) already
provide a foundation for persistent identity and reviewed changes.

Per-user preferences, situational needs, and Clara's broader identity are
different kinds of state. A request for quiet today need not become a permanent
preference. Likewise, one successful joke does not establish that the same style
fits every situation.

Adaptation should improve mutual understanding while leaving room for Clara to
offer a different perspective. Useful evidence includes whether an activity was
enjoyed, a remembered detail was correct, an interruption was welcome, or an
explicit preference was respected. A lack of correction alone is weak evidence
that an interpretation was right.

## How the ideas connect

These possibilities become more interesting in combination. Clara could hear a
guitar passage, remember earlier attempts, discuss what changed, quietly explore
an arrangement later, and bring it back when the user returns. The experience
would span perception, conversation, memory, initiative, shared activity, and
adaptation.

The engineering challenge is maintaining that continuity: observations grounded
in real inputs, memories linked to evidence, actions reflected in durable state,
and expression timed to the interaction. Model and pipeline choices should be
judged through those complete experiences, including real listening and visual
evaluation, rather than capability lists alone.
