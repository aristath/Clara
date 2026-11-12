package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"sync"
	"time"

	audio "github.com/aristath/go-audio-transcription/host"
	auth "github.com/aristath/go-auth"
	conversations "github.com/aristath/go-conversations"
	lighting "github.com/aristath/go-lighting"
	mcp "github.com/aristath/go-mcp-client"
	playbooks "github.com/aristath/go-playbook-runtime"
	sounds "github.com/aristath/go-sounds"
	j "github.com/aristath/go-storage/jsonvalue"
)

// ExecutionProvider retains physical lifetimes independently of replaceable Core
// observers. Core still owns scheduling, domain decisions and resource leases.
// This replaces the corresponding Node lifetime and owns runtime and lighting
// storage through their native packages.
type ExecutionProvider struct {
	id, templates  string
	calls          *physicalCalls
	observations   *physicalObservations
	runtime        *playbooks.Runtime
	mcp            *mcp.Server
	audio          *audio.Server
	lighting       *lighting.Application
	sounds         *sounds.Application
	sound          soundApplication
	effect         func(context.Context, string, string, any) (any, error)
	mu             sync.Mutex
	guard          *j.Object
	streams        *j.Object
	cleanupReady   bool
	audioLevels    audioLevels
	voiceFocus     *j.Object
	voiceSequences *j.Object
}

func NewExecutionProvider(root string, effect func(context.Context, string, string, any) (any, error)) *ExecutionProvider {
	p := &ExecutionProvider{id: uuid(), templates: filepath.Join(root, "model-templates"),
		observations: newPhysicalObservations(), runtime: playbooks.NewRuntime(filepath.Join(root, "playbook-runtime")),
		mcp: mcp.NewServer(context.Background()), audio: audio.NewServer(context.Background()), lighting: lighting.NewApplication(context.Background(), filepath.Join(root, "lighting", "animations"), ""), effect: effect, streams: j.New()}
	p.calls = newPhysicalCalls(context.Background(), p.execute)
	p.sounds = sounds.NewApplication()
	p.sound.init()
	p.audioLevels.init()
	return p
}

// Production binds the existing runtime guard transport before opening its
// endpoint. A replacement writer must restore positive observations first.
func (p *ExecutionProvider) RetainRuntimeInventory(exchange func(*j.Object) (*j.Object, error)) {
	p.runtime.RetainInventory(exchange)
}

// Call is available only on the existing private owner transport. No failed
// native operation is retried through another implementation.
func (p *ExecutionProvider) Call(ctx context.Context, action, user string, input any) (any, error) {
	user, err := auth.RequireUserID(user, "user id")
	if err != nil {
		return nil, err
	}
	q := objectValue(j.Clone(input))
	if q == nil {
		q = j.New()
	}
	if numbers, ok := q.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(q, numbers); err != nil {
			return nil, err
		}
		q.Del("numbers")
	}
	switch action {
	case "sounds":
		return p.soundRequest(ctx, user, q), nil
	case "soundSettings":
		return nil, p.configureSoundSettings(ctx, user, q)
	case "audio":
		return p.audioRequest(ctx, user, q)
	case "audioState":
		active := int(p.sound.active.Load())
		if objectValue(p.sound.status.Load().Get("loop")) != nil {
			active++
		}
		return j.New("initialized", p.audio.Initialized(), "active", p.audio.ActiveWork()+active, "streams", p.audio.ActiveStreams()), nil
	case "voiceFocus":
		return p.focusVoice(user, q), nil
	case "subconsciousActivity":
		if p.subconsciousActive() {
			return true, nil
		}
		// Unmigrated M5 callers still report their own model requests. This is
		// only a read of their activity; native inference never calls Node.
		if p.effect != nil {
			return p.effect(ctx, action, user, nil)
		}
		return false, nil
	case "jobProvider":
		if host := stringValue(q.Get("host")); host != "" && host != p.id {
			return j.New("status", "replaced", "host", p.id), nil
		}
		if q.Get("command") == "list" {
			p.calls.mu.Lock()
			stopping := p.calls.closed
			p.calls.mu.Unlock()
			return j.New("host", p.id, "calls", p.calls.inventory(user), "stopping", stopping), nil
		}
		result, err := p.calls.request(user, q)
		if err != nil {
			return nil, err
		}
		return result.Merge(j.New("host", p.id)), nil
	case "domainObservations":
		if saved := objectValue(q.Get("sounds")); saved != nil {
			p.sounds.Observe(saved)
		}
		result := p.observations.observe(q)
		if q.Get("ackOnly") != true && !q.Has("lookupCall") {
			result.Set("sounds", p.sounds.Checkpoint())
		}
		if input == nil {
			p.mu.Lock()
			result.Merge(j.New("playbookStreams", j.Clone(p.streams.Values()), "playbookCleanupReady", p.cleanupReady))
			p.mu.Unlock()
		}
		return result, nil
	case "authObservations":
		scope := stringValue(q.Get("scope"))
		if scope == filepath.Join(filepath.Dir(p.templates), "shared") {
			scope = ""
		}
		return p.observations.observeAuthentication(scope, objectValue(q.Get("state"))), nil
	case "playbookReferences":
		return p.runtime.Read("pendingReferences")
	case "playbookPrune":
		return p.runtime.Prune(values(q.Get("protectedIds")), contextNumber(q.Get("now")))
	case "playbookRuntime":
		return p.runtime.Read(stringValue(q.Get("method")), values(q.Get("args"))...)
	case "liveFacts":
		switch q.Get("command") {
		case "playbook-runs":
			return p.runtime.Read("listPlaybookRuns", contextNumber(q.Get("limit")))
		case "playbook-run":
			return p.runtime.Read("getPlaybookRun", stringValue(q.Get("id")))
		case "playbook-detail":
			steps, err := p.runtime.Read("listPlaybookRunSteps", stringValue(q.Get("id")))
			if err != nil {
				return nil, err
			}
			events, err := p.runtime.Read("listPlaybookRunEvents", stringValue(q.Get("id")), contextNumber(q.Get("limit")))
			return j.New("steps", steps, "events", events), err
		default:
			return nil, errors.New("Unknown live fact request")
		}
	case "playbookGuard":
		p.mu.Lock()
		defer p.mu.Unlock()
		result := playbooks.RunGuard(p.guard, q)
		p.guard = objectValue(result.Get("state"))
		return j.Clone(result), nil
	case "playbookCleanupReady":
		p.mu.Lock()
		p.cleanupReady = q.Get("ready") == true
		p.mu.Unlock()
		return nil, nil
	case "mcp":
		return p.clientMCP(ctx, q)
	case "contextProvider":
		return p.context(ctx, user, q)
	default:
		return nil, errors.New("Unknown native execution effect")
	}
}

func (p *ExecutionProvider) context(ctx context.Context, user string, q *j.Object) (any, error) {
	switch q.Get("provider") {
	case "playbook-transport":
		if q.Get("host") == p.id && objectValue(q.Get("stream")) != nil {
			p.mu.Lock()
			p.streams.Set(stringValue(q.Get("id")), j.Clone(q))
			p.mu.Unlock()
		}
		return nil, nil
	case "playbook-stream":
		record, err := p.runtime.Read("getPlaybookRun", q.Get("id"))
		if err != nil {
			return nil, err
		}
		p.mu.Lock()
		stream := objectValue(j.Clone(p.streams.Get(stringValue(q.Get("id")))))
		p.mu.Unlock()
		return j.New("host", p.id, "record", record, "stream", stream.Get("stream")), nil
	case "playbook-stream-expired":
		p.mu.Lock()
		defer p.mu.Unlock()
		id := stringValue(q.Get("id"))
		stream := objectValue(p.streams.Get(id))
		if q.Get("host") == p.id && objectValue(stream.Get("stream")).Get("generation") == q.Get("generation") {
			p.streams.Del(id)
		}
		return nil, nil
	case "mcp-pool":
		request := objectValue(q.Get("fields")).Copy()
		request.Set("op", q.Get("operation"))
		if q.Get("operation") == "types" {
			handle := objectValue(request.Get("handle"))
			request = j.New("op", "call", "generation", handle.Get("generation"), "name", "type_configuration", "args", j.New("user", user, "schemas", true))
		}
		reply, err := physicalMCPQuery(ctx, p.mcp, request)
		if err != nil {
			return nil, err
		}
		if reply.Get("error") != nil {
			return nil, errors.New(stringValue(reply.Get("error")))
		}
		return reply.Get("value"), nil
	default:
		if p.effect == nil {
			return nil, errors.New("Application context provider is unavailable")
		}
		return p.effect(ctx, "contextProvider", user, q)
	}
}

func (p *ExecutionProvider) records(operations []any) *j.Object {
	var publication *playbooks.Publication
	var err error
	for {
		if publication == nil {
			p.mu.Lock()
			prepared := values(j.Clone(operations))
			for _, entry := range prepared {
				op := objectValue(entry)
				if op.Get("method") == "admitManualExecution" {
					args := values(op.Get("args"))
					if len(args) == 0 || objectValue(args[0]) == nil {
						continue
					}
					input := objectValue(args[0])
					active := playbooks.RunGuard(p.guard, j.New("op", "get", "playbookId", objectValue(input.Get("run")).Get("playbookId")))
					input.Set("activeRun", active.Get("active"))
				}
			}
			publication, err = p.runtime.Prepare(prepared...)
			p.mu.Unlock()
		}
		if err == nil {
			err = p.runtime.Commit(publication)
		}
		if err == nil {
			return j.New("value", publication.Value)
		}
		failure := physicalFailure(err)
		if objectValue(failure.Get("failure")).Get("storage") != true {
			return failure
		}
		// The original result and redo stay together until publication repairs.
		// Neither observer cancellation nor shutdown may replay the operations.
		log.Printf("Playbook publication retained; retrying: %v", err)
		time.Sleep(3 * time.Second)
		err = nil
	}
}

func (p *ExecutionProvider) execute(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
	if input.Get("operation") != "tool-effect" {
		return physicalFailure(errors.New("Unknown physical job provider"))
	}
	effect, job := objectValue(input.Get("effect")), objectValue(input.Get("job"))
	switch effect.Get("kind") {
	case "playbook-javascript":
		return physicalJavascript(ctx, effect, call)
	case "playbook-model-request", "chat-model-request":
		return physicalModel(ctx, p.templates, effect, call)
	case "playbook-record":
		return p.records(values(effect.Get("operations")))
	case "shell", "playbook-process":
		return physicalProcess(ctx, effect)
	case "playbook-guard":
		source := effect.Get("source")
		if source == nil {
			source = "manual"
		}
		value, err := p.Call(ctx, "playbookGuard", call.user, j.New("op", "acquire", "playbookId", effect.Get("playbookId"),
			"run", j.New("source", source, "runId", effect.Get("runId"), "title", effect.Get("title")), "now", float64(time.Now().UnixMilli())))
		if err != nil {
			return physicalFailure(err)
		}
		result := objectValue(value)
		if active := objectValue(result.Get("active")); active != nil {
			message := "Playbook \"" + stringValue(active.Get("playbookId")) + "\" is already running"
			if effect.Has("source") {
				message += " from " + stringValue(active.Get("source"))
				if title := stringValue(active.Get("title")); title != "" {
					message += " (" + title + ")"
				}
			}
			return physicalFailure(errors.New(message))
		}
		call.retain(func() error {
			_, err := p.Call(context.Background(), "playbookGuard", call.user, j.New("op", "release", "token", result.Get("token")))
			return err
		})
		return j.New("value", nil)
	case "mcp-connect", "mcp-call", "mcp-search":
		return p.mcpEffect(ctx, effect, job, call)
	case "playbook-read":
		value, err := p.readRun(ctx, stringValue(effect.Get("runId")), contextNumber(effect.Get("waitSeconds")))
		if err != nil {
			return physicalPlaybookFailure(err)
		}
		return j.New("value", value)
	case "playbook-run":
		return p.runPlaybook(ctx, call.user, input, call)
	case "subconscious-completion", "automation-completion":
		return physicalCompletion(ctx, p.templates, effect)
	case "presence-dates":
		value, err := resolvePresenceDates(values(effect.Get("dates")), objectValue(effect.Get("known")))
		if err != nil {
			return physicalFailure(err)
		}
		return j.New("value", value)
	case "media-backend-delete":
		return physicalMediaDelete(ctx, effect)
	case "lighting":
		var input any
		if args := values(effect.Get("args")); len(args) > 0 {
			input = args[0]
		}
		value, err := p.lighting.Call(ctx, stringValue(effect.Get("method")), input)
		if err != nil {
			return physicalFailure(err)
		}
		return j.New("value", value)
	case "audio-request", "audio-capture", "audio-playback", "speech-playback", "speech-prepare":
		return p.audioEffect(ctx, effect, call)
	case "display-speech":
		return p.displaySpeech(ctx, effect)
	case "display-request":
		return p.displayRequest(ctx, call.user, effect)
	case "display-open":
		return p.openDisplayChat(ctx, effect)
	case "sound":
		return p.soundEffect(ctx, effect, call)
	case "media-process", "url-summarizer":
		// Explicit remaining application/device leaves. The native call retains
		// their lifetime and structured result; Node must not wrap another registry.
		if p.effect != nil {
			value, err := p.effect(ctx, "physicalLeaf", call.user, input.Copy().Merge(j.New("physicalId", p.id+":"+call.id)))
			if err != nil {
				return physicalFailure(&conversations.JobOutcomeUnknown{Err: err})
			}
			reply := objectValue(value)
			if reply == nil || !reply.Has("value") && !reply.Has("failure") {
				return physicalFailure(&conversations.JobOutcomeUnknown{Err: errors.New("Physical leaf returned no accepted outcome")})
			}
			return reply
		}
	}
	return physicalFailure(errors.New("Physical tool effect " + stringValue(effect.Get("kind")) + " is unavailable"))
}

// Close stops new admissions, but never cancels useful work to meet a deadline.
// A timed-out close leaves every handle and the canonical writer alive for repair.
func (p *ExecutionProvider) StopAdmission() {
	p.calls.mu.Lock()
	p.calls.closed = true
	p.calls.mu.Unlock()
}

func (p *ExecutionProvider) Close(ctx context.Context) error {
	p.StopAdmission()
	done := make(chan struct{})
	go func() { p.calls.running.Wait(); close(done) }()
	select {
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-done:
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		p.calls.mu.Lock()
		retained := len(p.calls.calls.Keys())
		p.calls.mu.Unlock()
		if retained == 0 && p.sound.active.Load() == 0 {
			break
		}
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-ticker.C:
		}
	}
	if err := p.runtime.Close(); err != nil {
		return err
	}
	p.mcp.Pool.Shutdown()
	p.sound.mu.Lock()
	p.sound.closed.Store(true)
	p.sound.loop.finish()
	p.sound.interrupted.finish()
	p.sound.loop, p.sound.interrupted = nil, nil
	p.sound.publishStatusLocked()
	p.sound.mu.Unlock()
	p.audioLevels.close()
	for p.audio.ActiveWork() > 0 {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-ticker.C:
		}
	}
	p.audio.Close()
	p.lighting.Shutdown()
	return nil
}
