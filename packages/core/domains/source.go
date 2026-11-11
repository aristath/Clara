package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"sync"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The surviving host carries these opaque, positive observations together.
// A phone-source outage must not prevent unrelated application work.
type applicationSource struct {
	storage.DirectoryIdentity
	Shared    *storage.DirectoryIdentity `json:"shared,omitempty"`
	PhoneLink bool                       `json:"phoneLink,omitempty"`
}

// Private calls remain available during this read-only handoff: a cold legacy
// host may need settings before it can answer the callback. Public requests retry
// admission after a failed handoff instead of seeing fresh defaults.
func (h *Handler) restoreObservations(ctx context.Context) error {
	h.restoreMu.Lock()
	defer h.restoreMu.Unlock()
	if h.restored {
		return nil
	}
	var compaction, queue *j.Object
	historyReady := false
	if h.effect != nil {
		var editors sync.WaitGroup
		hasEditor := false
		value, err := h.callback(ctx, "domainObservations", h.defaultUser, nil)
		if err != nil {
			return err
		}
		if observed, ok := value.(*j.Object); ok {
			h.playbookInventoryMu.Lock()
			if h.playbookInventory == nil {
				h.playbookInventory = objectValue(j.Clone(observed.Get("playbookRuntimeInventory")))
			}
			h.playbookInventoryMu.Unlock()
			historyReady = observed.Get("playbookCleanupReady") == true
			compaction = objectValue(observed.Get("chatCompaction"))
			queue = objectValue(observed.Get("chatQueue"))
			if err := h.definitions.ObserveDefinitionSources(objectValue(observed.Get("definitionSources"))); err != nil {
				return err
			}
			if err := h.observeMedia(observed.Get("media")); err != nil {
				return err
			}
			if summaries, ok := observed.Get("sessionSummaries").(*j.Object); ok {
				h.conversations.ObserveSummaries(summaries)
			}
			if conversation, ok := observed.Get("conversation").(*j.Object); ok {
				h.conversations.Observe(conversation)
			}
			for _, state := range values(observed.Get("liveRuns")) {
				h.liveRuns.Restore(objectValue(state))
			}
			for _, value := range values(observed.Get("playbookStreams")) {
				stream := objectValue(value)
				reply := h.playbookStreamCall(stream.Copy().Merge(j.New("command", "get")))
				if reply.Has("error") {
					log.Printf("Playbook live replay observation needs repair: %v", reply.Get("error"))
					continue
				}
				if reply.Get("result") == nil {
					// Replay may have expired while Core was being replaced. Free
					// only its matching physical transport, never a newer run.
					_, _ = h.contextProvider(ctx, h.defaultUser, "playbook-stream-expired", j.New("host", stream.Get("host"), "id", stream.Get("id"), "generation", objectValue(stream.Get("stream")).Get("generation")))
				}
			}
			h.liveRestoreMu.Lock()
			h.liveRestored = true
			h.liveRestoreMu.Unlock()
			if source, ok := observed.Get("source").(*j.Object); ok {
				if err := h.observeSource(source); err != nil {
					return err
				}
			}
			if err := h.observeAgenda(observed.Get("agenda")); err != nil {
				return err
			}
			if settings, ok := observed.Get("observation").(*j.Object); ok {
				h.settings.Observe(settings)
			}
			if calls, ok := observed.Get("active").([]any); ok {
				for _, value := range calls {
					call, ok := value.(*j.Object)
					if !ok {
						continue
					}
					retained := call
					if call.Get("domain") == "tool" {
						call, _ = call.Get("pending").(*j.Object)
					}
					if call == nil {
						continue
					}
					user, err := h.userID(stringValue(call.Get("user")))
					if err != nil {
						return err
					}
					switch call.Get("domain") {
					case "soul-runtime":
						if publication := objectValue(call.Get("publication")); publication != nil && call.Get("published") == nil {
							q, err := h.identityInput(user, publication)
							if err != nil {
								return err
							}
							if reply := h.identity.Retain(q); reply.Error != "" {
								return errors.New(reply.Error)
							}
						}
					case "automation-tool":
						if scope := objectValue(call.Get("scope")); scope != nil && call.Get("prepared") != nil {
							// Restore the existing prepared envelope before new
							// admissions. Failure leaves the original frame in
							// the host receipt for recovery, not a fresh mutation.
							_, _ = h.automationNative(scope.Copy().Merge(j.New("op", "filesRecover")))
						}
					case "settings":
						q, err := h.settingInput(user, call)
						if err != nil {
							return err
						}
						if problem := h.settings.Retain(q); problem != nil {
							return errors.New(stringValue(problem.Get("error")))
						}
					case "scratchpad", "file-write":
						q, err := h.scratchpadRequest(user, call)
						if err != nil {
							return err
						}
						h.workspace.RetainScratchpad(q)
					case "identity":
						q, err := h.identityInput(user, call)
						if err != nil {
							return err
						}
						if reply := h.identity.Retain(q); reply.Error != "" {
							return errors.New(reply.Error)
						}
					}
					// The trusted surviving host retained this Go-authored Unix
					// consumer identity together with the prepared continuation.
					id, consumer := stringValue(retained.Get("callId")), stringValue(retained.Get("consumer"))
					if id != "" && consumer != "" && retainedWrite(retained) {
						h.pendingMu.Lock()
						pending := h.retainWriteLocked(id, consumer, retained)
						if retained.Get("public") == true && retained.Get("domain") == "settings" && retained.Get("apply") == "device" && pending.release == nil {
							hasEditor = true
							editors.Add(1)
							pending.release = editors.Done
						}
						h.pendingMu.Unlock()
					}
				}
			}
		}
		if hasEditor {
			h.deviceEdits.Lock()
			go func() {
				editors.Wait()
				h.deviceEdits.Unlock()
			}()
		}
	}
	h.restored = true
	if historyReady {
		h.startPlaybookCleanup()
	}
	if compaction.Get("enabled") == true {
		h.startCompactor(compaction)
	}
	if queue.Get("enabled") == true {
		h.startChatQueue(queue)
	}
	return nil
}

// Public-only reads also establish known storage. Hand those opaque observations
// to the surviving execution host before acknowledging a request, so replacing
// the Go owner cannot turn a previously observed missing record into defaults.
func (h *Handler) rememberObservations(ctx context.Context) error {
	if h.effect == nil {
		return nil
	}
	h.mirrorMu.Lock()
	defer h.mirrorMu.Unlock()
	source, err := h.sourceRoot(nil)
	if err != nil {
		return err
	}
	state := j.New("definitionSources", wireObject(h.definitions.DefinitionSources()), "source", wireObject(source), "observation", h.settings.Checkpoint(), "agenda", h.agendaCheckpoint(), "conversation", h.conversations.Checkpoint(), "sessionSummaries", h.conversations.SummaryCheckpoint(), "media", h.mediaCheckpoint(), "chatCompaction", h.compactionCheckpoint(), "chatQueue", h.chatQueueCheckpoint())
	encoded := string(j.Encode(state))
	if encoded == h.mirrored {
		return nil
	}
	if _, err := h.callback(ctx, "domainObservations", h.defaultUser, state); err != nil {
		return err
	}
	h.mirrored = encoded
	return nil
}

// Restore trusted native observations without opening their sources. Each
// actual operation checks the identity it needs; unrelated reads remain usable.
func (h *Handler) observeSource(observed *j.Object) error {
	var original applicationSource
	if err := decode(observed, &original); err != nil {
		return err
	}
	path, err := filepath.Abs(h.root)
	if err != nil {
		return err
	}
	if original.Path != path || original.ID == "" {
		return errors.New("Original application storage identity is required")
	}
	if original.Shared != nil && (original.Shared.Path != filepath.Join(path, "shared") || original.Shared.ID == "") {
		return errors.New("Original shared storage identity is required")
	}
	h.sourceMu.Lock()
	defer h.sourceMu.Unlock()
	if h.source != nil {
		if h.source.ID != original.ID {
			return errors.New("Original application storage identity is required")
		}
		if h.source.Shared != nil {
			original.Shared = h.source.Shared
		}
		original.PhoneLink = original.PhoneLink || h.source.PhoneLink
	}
	h.source = &original
	return nil
}
func (h *Handler) sourceRoot(observed *j.Object) (*applicationSource, error) {
	if observed != nil {
		if err := h.observeSource(observed); err != nil {
			return nil, err
		}
	}
	h.sourceMu.Lock()
	defer h.sourceMu.Unlock()
	if h.source == nil {
		identity, err := storage.SnapshotDirectory(h.root)
		if err != nil {
			return nil, err
		}
		h.source = &applicationSource{DirectoryIdentity: *identity}
	}
	copy := *h.source
	return &copy, copy.Check()
}

func (h *Handler) displaySource(observed *j.Object) (*applicationSource, error) {
	source, err := h.sourceRoot(observed)
	if err != nil {
		return source, err
	}
	if source.Shared == nil {
		identity, err := storage.SnapshotDirectory(filepath.Join(h.root, "shared"))
		if err != nil {
			return source, err
		}
		h.sourceMu.Lock()
		if h.source.Shared == nil {
			h.source.Shared = identity
		}
		*source = *h.source
		h.sourceMu.Unlock()
	}
	return source, source.Shared.Check()
}

func (h *Handler) rememberPhoneLink(q *j.Object) {
	h.sourceMu.Lock()
	h.source.PhoneLink = true
	source := *h.source
	h.sourceMu.Unlock()
	q.Set("source", wireObject(&source))
}
