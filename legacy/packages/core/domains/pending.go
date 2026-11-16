package domains

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type consumerKey struct{}
type advancingWriteKey struct{}

// WithConsumer receives the process identity established by the Unix transport,
// never a PID supplied in request JSON (which may use another PID namespace).
func WithConsumer(ctx context.Context, process string) context.Context {
	return context.WithValue(ctx, consumerKey{}, process)
}

type pendingWrite struct {
	sync.Mutex
	consumer string
	public   bool
	user     string
	domain   string
	release  func()
	input    *j.Object
	reply    *j.Object
	finished bool
	orphan   bool // guarded by Handler.pendingMu
}

func retainedWrite(input *j.Object) bool {
	switch input.Get("domain") {
	case "display-application":
		return input.Get("op") == "perform"
	case "playbook-application":
		// Completed admission remains a replayable receipt, not an unfinished write.
		return objectValue(input.Get("completed")) == nil && (input.Get("command") == "start" || input.Get("command") == "enqueue" || input.Get("command") == "cancel")
	case "chat-background":
		return input.Get("command") == "title" || input.Get("command") == "recall" || input.Get("command") == "preview-context"
	case "media-processing-step", "automation-tool", "memory-write", "audio-application", "voice-command", "voice-focus", "sound-catalog", "sound-media":
		return true
	case "tool-invoke":
		return true
	case "conversation-tool":
		return input.Get("op") == "conversation_memory_write" || input.Get("op") == "chat_write_file" || input.Get("op") == "create_chat"
	case "conversation-write", "tool-delivery":
		return true
	case "identity":
		return input.Get("op") == "mutate" || input.Get("op") == "publish"
	case "scratchpad", "file-write":
		return input.Get("op") == "write" || input.Get("op") == "write-json"
	case "tool":
		if automationToolRequest(input) {
			return true
		}
		return input.Get("op") == "scratchpad_write" || input.Get("op") == "scratchpad_json_write" || input.Get("op") == "write_file" || input.Get("op") == "finish_identity_edit"
	case "playbook-definitions":
		switch objectValue(input.Get("request")).Get("op") {
		case "create", "delete", "writeFile", "createFile", "deleteFile", "updateMeta", "copy":
			return true
		}
	case "settings":
		switch input.Get("op") {
		case "save-device", "save-editor", "set-subconscious", "save-user", "write-device", "publish":
			return true
		}
	}
	return false
}

// privateRequest retains local writes and native invocation outcomes in the
// existing receipt. A live caller advances its plan; if it exits, the surviving
// owner finishes accepted work so a native file/profile queue cannot stay held.
func (h *Handler) privateRequest(ctx context.Context, input *j.Object) *j.Object {
	if err := ctx.Err(); err != nil {
		return j.New("error", err.Error())
	}
	consumer, transport := ctx.Value(consumerKey{}).(string)
	id := stringValue(input.Get("callId"))
	if transport && consumer == "" && retainedWrite(input) {
		return j.New("error", "Write retained while its caller process identity is unavailable", "retryable", true, "next", input.Copy(), "delay", 250)
	}
	if consumer == "" || id == "" || !retainedWrite(input) {
		return h.privateCallContext(ctx, input)
	}
	h.pendingMu.Lock()
	if err := ctx.Err(); err != nil {
		h.pendingMu.Unlock()
		return j.New("error", err.Error())
	}
	call := h.retainWriteLocked(id, consumer, input)
	h.pendingMu.Unlock()
	return h.advanceWrite(id, call, input)
}

func (h *Handler) retainWriteLocked(id, consumer string, input *j.Object) *pendingWrite {
	call := h.pending[id]
	if call == nil {
		call = &pendingWrite{consumer: consumer, input: j.Clone(input).(*j.Object), public: input.Get("public") == true, user: stringValue(input.Get("user")), domain: stringValue(input.Get("domain"))}
		if call.domain == "audio-application" || call.domain == "display-application" {
			call.input.Set("consumer", consumer)
		}
		if h.pending == nil {
			h.pending = map[string]*pendingWrite{}
		}
		h.pending[id] = call
	}
	if !h.watching {
		h.watching = true
		go h.watchCallers()
	}
	return call
}

func (h *Handler) advanceWrite(id string, call *pendingWrite, input *j.Object) *j.Object {
	if call.domain == "voice-command" {
		h.voiceCommandMu.Lock()
		defer h.voiceCommandMu.Unlock()
	}
	call.Lock()
	defer call.Unlock()
	if call.finished {
		return j.Clone(call.reply).(*j.Object)
	}
	// Orphan recovery uses the latest Go-authored continuation. A live caller
	// may still be obtaining a lost preparation reply before it can retain it.
	if input == nil || call.domain == "media-processing-step" || call.domain == "playbook-definitions" || call.input.Get("domain") == "conversation-write" && objectValue(call.input.Get("request")).Get("command") == "recover" || call.input.Get("domain") == "display-application" || call.input.Get("domain") == "voice-focus" || call.input.Get("domain") == "voice-command" || call.input.Get("domain") == "audio-application" || call.input.Get("domain") == "memory-write" || call.input.Get("domain") == "tool-delivery" || call.input.Get("domain") == "chat-background" || automationToolRequest(call.input) && input.Get("acknowledged") != true && objectValue(input.Get("context")).Get("acknowledged") != true {
		// These native frames have no caller-authored outcomes or codecs. A
		// lost preparation reply must resume the retained publication, even
		// when the still-live caller only knows its earlier request.
		input = call.input
	}
	// Direct identity/settings callers retain their prepared plan here before
	// advancing it. Their orphan recovery uses this same path after caller loss.
	if call.public && input.Get("localWrite") == true {
		observations := j.New()
		if call.domain == "playbook-definitions" {
			observations.Set("definitionSources", wireObject(h.definitions.DefinitionSources()))
		}
		if err := h.rememberPublicWrite(h.done, call.user, input.Copy(), observations); err != nil {
			return j.New("error", err.Error(), "next", input.Copy(), "delay", 250)
		}
	}
	reply := h.privateCallContext(context.WithValue(h.done, advancingWriteKey{}, call), input)
	call.reply = reply
	call.input, _ = reply.Get("next").(*j.Object)
	if call.input != nil {
		call.input.Set("consumer", call.consumer)
	}
	if call.input == nil {
		call.finished = true
		h.pendingMu.Lock()
		if h.pending[id] == call {
			delete(h.pending, id)
		}
		h.pendingMu.Unlock()
	}
	return j.Clone(reply).(*j.Object)
}

// Direct Go invocations share the same restored recovery entry as private HTTP
// callers. Serialize acknowledgement with any orphan advancement before clearing
// its surviving receipt, so an in-flight publisher cannot recreate that receipt.
func (h *Handler) forgetToolInvocation(ctx context.Context, user, id string) error {
	if id == "" {
		return nil
	}
	h.pendingMu.Lock()
	call := h.pending[id]
	h.pendingMu.Unlock()
	if call == nil || ctx.Value(advancingWriteKey{}) == call {
		return h.forgetPublicWrite(ctx, user, id)
	}
	call.Lock()
	defer call.Unlock()
	if call.user != user {
		return errors.New("Tool acknowledgement belongs to its original invocation")
	}
	if err := h.forgetPublicWrite(ctx, user, id); err != nil {
		return err
	}
	call.finished, call.input, call.reply = true, nil, j.New("acknowledged", true)
	h.pendingMu.Lock()
	if h.pending[id] == call {
		delete(h.pending, id)
	}
	h.pendingMu.Unlock()
	return nil
}

func (h *Handler) watchCallers() {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-h.done.Done():
			return
		case <-ticker.C:
			h.pendingMu.Lock()
			if len(h.pending) == 0 {
				h.watching = false
				h.pendingMu.Unlock()
				return
			}
			for id, call := range h.pending {
				if !call.orphan && storage.WriterExited(call.consumer) {
					call.orphan = true
					go h.finishOrphan(id, call)
				}
			}
			h.pendingMu.Unlock()
		}
	}
}

func (h *Handler) finishOrphan(id string, call *pendingWrite) {
	if call.release != nil {
		defer call.release()
	}
	for {
		if h.done.Err() != nil {
			return
		}
		reply := h.advanceWrite(id, call, nil)
		if reply.Get("next") == nil {
			if !call.public || h.rememberObservations(h.done) == nil && h.forgetPublicWrite(h.done, call.user, id) == nil {
				return
			}
		}
		delay := time.NewTimer(250 * time.Millisecond)
		select {
		case <-h.done.Done():
			delay.Stop()
			return
		case <-delay.C:
		}
	}
}

// Close stops background recovery when the application owner shuts down.
func (h *Handler) Close() {
	h.stopServiceStarts()
	h.StopHeartbeat()
	h.executionAdmission.Lock()
	h.executionClosing.Store(true)
	h.executionDraining.Store(true)
	h.executionDrainHost = ""
	h.executionAdmission.Unlock()
	h.recallMu.Lock()
	h.recallStopped = true
	h.recallMu.Unlock()
	soul := h.stopSoul(true)
	h.stopThinking(true)
	h.detachAutomations()
	h.stopCalendarSync()
	playbookClose, stopPlaybookClose := context.WithTimeout(context.Background(), 25*time.Second)
	if err := h.detachPlaybookQueue(playbookClose); err != nil {
		// A permanently unavailable publication must not trap replacement. End
		// only its local observer; the original native receipt stays retained.
		_ = h.DetachExecution(playbookClose)
		log.Printf("Playbook queue replacement retains its original publication: %v", err)
	}
	h.stopMediaCleanup()
	h.stopPlaybookCleanup()
	if err := h.detachPlaybooks(playbookClose); err != nil {
		log.Printf("Playbook replacement retains its original invocation: %v", err)
	}
	stopPlaybookClose()
	h.detachPlaybookStreams()
	h.detachChatQueue()
	h.detachChats()
	h.detachCompactor()
	h.liveRuns.Detach()
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	if err := h.DetachExecution(ctx); err != nil {
		log.Printf("Execution replacement retains its original provider outcomes: %v", err)
	}
	cancel()
	h.cancel()
	if soul != nil {
		soul.workers.Wait()
	}
	if h.notificationDone != nil {
		<-h.notificationDone
	}
	h.closeNotifications()
	_ = h.agenda.Close()
	h.settings.Close()
	h.definitions.Close()
}
