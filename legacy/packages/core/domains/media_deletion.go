package domains

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type mediaDeletionCall struct {
	done chan struct{}
	err  error
}

func deletionJob(user, id string) *j.Object {
	return j.New("id", "media-delete:"+user+":"+id, "direct", true, "mediaDeletion", id, "owner", j.New("userId", user))
}

func (x *executionRuntime) deleteBackend(ctx context.Context, job *j.Object, backend media.Backend, observeOnly bool) error {
	h := x.handler
	if backend.Kind == "image-reference" {
		if observeOnly {
			return errors.New("Image retention cleanup is waiting for repair; restore its canonical intent before retrying the original target")
		}
		if !videoJobID.MatchString(backend.ID) {
			return errors.New("Invalid image retention link")
		}
		provider, err := h.imageProvider()
		if err != nil {
			return err
		}
		_, status, err := provider.json(ctx, http.MethodDelete, "/api/links/"+backend.ID, nil)
		if status == 404 {
			return nil
		}
		return err
	}
	operation := "cleanup:" + backend.Kind + ":" + backend.ID
	if observeOnly {
		reply, err := x.providerRequest(ctx, jobUser(job), j.New("command", "status", "id", x.providerID(job, operation)))
		if err != nil {
			return err
		}
		if reply.Get("status") == "missing" {
			return errors.New("Media cleanup progress is damaged; restore its canonical intent before retrying the original target")
		}
	}
	config, err := h.mediaRuntime()
	if err != nil {
		return err
	}
	var effect *j.Object
	if backend.Kind == "image" {
		command := process.Request{File: "python3", Args: []string{filepath.Join(h.appRoot, "scripts/clara_media_cleanup.py")}, Cwd: h.appRoot,
			Env:       map[string]any{"MEDIA_STORES": string(j.Encode(objectValue(config.Get("media")).Get("imageStores"))), "MEDIA_JOB_ID": backend.ID},
			TimeoutMs: 30000, Binary: true, OwnDescendantSessions: true}
		effect = j.New("kind", "playbook-process", "request", wireObject(command))
	} else {
		base := strings.TrimRight(stringValue(objectValue(config.Get("services")).Get("videoBaseUrl")), "/")
		effect = j.New("kind", "media-backend-delete", "url", base+"/jobs/"+url.PathEscape(backend.ID))
	}
	reply, err := x.waitProvider(ctx, job, operation, j.New("operation", "tool-effect", "job", job, "effect", effect))
	if err != nil {
		return err
	}
	value, failure := providerOutcome(reply)
	if failure == nil && backend.Kind == "image" {
		var result process.Result
		if err := decode(value, &result); err != nil {
			failure = err
		} else if result.ExitCode == nil || *result.ExitCode != 0 || result.TimedOut || result.Cancelled || result.BufferExceeded {
			failure = errors.New("Image backend cleanup is pending: " + string(result.StderrBytes))
		}
	} else if failure == nil {
		status := contextNumber(objectValue(value).Get("status"))
		if status != 404 && (status < 200 || status >= 300) {
			failure = fmt.Errorf("Media files were removed; video backend cleanup is pending (HTTP %v)", status)
		}
	}
	if failure != nil {
		// A rejected attempt can retry, but first retire that exact physical
		// receipt. A success stays retained until canonical acknowledgement.
		if err := x.acknowledgeProviders(ctx, job); err != nil {
			return err
		}
		return failure
	}
	return nil
}

func settleMediaDeletion(ctx context.Context, id string, save func() error) error {
	reported := false
	for {
		if err := save(); err == nil {
			return nil
		} else if !reported {
			log.Printf("Media cleanup %s accepted; retrying local settlement: %v", id, err)
			reported = true
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func (x *executionRuntime) finishMediaDeletion(ctx context.Context, user string, deletion *media.Deletion, observeOnly bool) error {
	h := x.handler
	if deletion.CancelPending && !observeOnly {
		if err := x.cancelMediaWork(ctx, deletion); err != nil {
			return err
		}
	}
	refs, err := h.currentMediaReferences(ctx)
	if err != nil {
		return err
	}
	value, err := h.mediaRun(ctx, user, "finish-delete", media.Record{"deletion": plainMedia(wireObject(deletion)), "references": plainMedia(refs), "usersDirectory": filepath.Join(h.root, "users")})
	if err != nil {
		return err
	}
	var backends []media.Backend
	if err := decode(orderedMedia(value), &backends); err != nil {
		return err
	}
	job := deletionJob(user, deletion.ID)
	job.Set("mediaDeletionRecord", wireObject(deletion))
	for _, backend := range backends {
		refs, err = h.currentMediaReferences(ctx)
		if err != nil {
			return err
		}
		target := plainMedia(wireObject(backend))
		allowed, err := h.mediaRun(ctx, user, "cleanup-allowed", media.Record{"backend": target, "references": plainMedia(refs), "usersDirectory": filepath.Join(h.root, "users")})
		if err != nil {
			return err
		}
		if allowed == true {
			if err := x.deleteBackend(ctx, job, backend, observeOnly); err != nil {
				return err
			}
		}
		if err := settleMediaDeletion(ctx, deletion.ID, func() error {
			_, err := h.mediaRun(ctx, user, "ack-delete-backend", media.Record{"id": deletion.ID, "backend": target})
			return err
		}); err != nil {
			return err
		}
		if err := settleMediaDeletion(ctx, deletion.ID, func() error { return x.acknowledgeProviders(ctx, job) }); err != nil {
			return err
		}
	}
	if err := settleMediaDeletion(ctx, deletion.ID, func() error {
		_, err := h.mediaRun(ctx, user, "complete-delete", media.Record{"id": deletion.ID})
		return err
	}); err != nil {
		return err
	}
	return settleMediaDeletion(ctx, deletion.ID, func() error { return x.acknowledgeProviders(ctx, job) })
}

func (h *Handler) startMediaDeletion(x *executionRuntime, user string, deletion *media.Deletion, observeOnly bool) (*mediaDeletionCall, bool) {
	key := user + ":" + deletion.ID
	h.mediaDeleteMu.Lock()
	defer h.mediaDeleteMu.Unlock()
	if call := h.mediaDeletes[key]; call != nil {
		return call, false
	}
	if h.mediaDeletes == nil {
		h.mediaDeletes = map[string]*mediaDeletionCall{}
	}
	call := &mediaDeletionCall{done: make(chan struct{})}
	h.mediaDeletes[key] = call
	h.mediaActive.Add(1)
	go func() {
		defer h.mediaActive.Add(-1)
		call.err = x.finishMediaDeletion(x.host.ObservationContext(), user, deletion, observeOnly)
		h.mediaDeleteMu.Lock()
		delete(h.mediaDeletes, key)
		close(call.done)
		h.mediaDeleteMu.Unlock()
	}()
	return call, true
}

func (h *Handler) deleteMediaFiles(ctx context.Context, user, id string, frame *j.Object) (bool, error) {
	return h.deleteMediaFilesPolicy(ctx, user, id, frame, false)
}

func (h *Handler) deleteMediaFilesPolicy(ctx context.Context, user, id string, frame *j.Object, cancelPending bool) (bool, error) {
	var deletion *media.Deletion
	observeOnly := false
	if frame.Get("mediaDeletionOwner") == user && frame.Get("mediaDeletionRecord") != nil {
		var err error
		deletion, err = media.ParseDeletion(plainMedia(frame.Get("mediaDeletionRecord")))
		if err != nil || deletion.ID != id {
			return false, errors.New("Retained media deletion does not match its original target")
		}
	}
	found, err := h.mediaRun(ctx, user, "has-deletion", media.Record{"id": id})
	if err != nil && deletion == nil {
		return false, err
	}
	if err == nil && found != true {
		return frame.Get("mediaDeletionOwner") == user, nil
	}
	if deletion != nil {
		value, err := h.mediaRun(ctx, user, "read-deletion", media.Record{"id": id})
		if err == nil {
			deletion, _ = value.(*media.Deletion)
		} else if os.IsNotExist(err) {
			return true, nil
		} else {
			// The retained plan can observe surviving effects while damaged
			// canonical progress waits for repair. It cannot authorize a new
			// cleanup whose earlier acknowledgement is no longer readable.
			observeOnly = true
		}
	}
	refs, err := h.currentMediaReferences(ctx)
	if err != nil {
		return false, err
	}
	x, err := h.bindChatExecution(ctx, user, j.New())
	if err != nil {
		return false, err
	}
	if frame != nil {
		// Retain this caller's accepted target in its existing opaque frame.
		// A lost completion reply can then observe the already deleted target
		// without turning successful cleanup into an absent first request.
		if err := x.retainInvocationFrame(x.host.ObservationContext(), user, frame.Copy().Merge(j.New("mediaDeletionOwner", user))); err != nil {
			return false, err
		}
	}
	if deletion == nil {
		value, err := h.mediaRun(ctx, user, "begin-delete", media.Record{"id": id, "cancelPending": cancelPending, "references": plainMedia(refs), "usersDirectory": filepath.Join(h.root, "users")})
		if err != nil || value == nil {
			return false, err
		}
		var ok bool
		deletion, ok = value.(*media.Deletion)
		if !ok {
			return false, errors.New("Media deletion is unavailable")
		}
		if deletion == nil {
			return false, nil
		}
	}
	if frame != nil {
		if err := x.retainInvocationFrame(x.host.ObservationContext(), user, frame.Copy().Merge(j.New("mediaDeletionOwner", user, "mediaDeletionRecord", wireObject(deletion)))); err != nil {
			return false, err
		}
	}
	h.startMediaCleanup()
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		return false, err
	}
	call, _ := h.startMediaDeletion(x, user, deletion, observeOnly)
	select {
	case <-ctx.Done():
		return false, context.Cause(ctx)
	case <-call.done:
		return call.err == nil, call.err
	}
}

func (h *Handler) deleteLibraryMedia(ctx context.Context, user, id string, frame *j.Object) (bool, error) {
	deleted, err := h.deleteMediaFilesPolicy(ctx, user, id, frame, true)
	if deleted || err != nil || user != h.defaultUser || user == "clara" {
		return deleted, err
	}
	if frame.Get("mediaDeletionOwner") == "clara" {
		return h.deleteMediaFilesPolicy(ctx, "clara", id, frame, true)
	}
	visible, err := h.mediaRun(ctx, user, "visible", media.Record{"id": id})
	if err != nil {
		return false, err
	}
	for _, row := range visible.([]media.VisibleRecord) {
		if row.Shared {
			return h.deleteMediaFilesPolicy(ctx, row.Owner, id, frame, true)
		}
	}
	return false, nil
}

func (h *Handler) retryMediaDeletions(ctx context.Context) error {
	value, err := h.mediaRun(ctx, h.defaultUser, "scan-deletions", media.Record{"usersDirectory": filepath.Join(h.root, "users")})
	if err != nil {
		return err
	}
	x, err := h.bindChatExecution(ctx, h.defaultUser, j.New())
	if err != nil {
		return err
	}
	if err := x.reconcileMediaDeletions(ctx); err != nil {
		return err
	}
	var waiting sync.WaitGroup
	for _, row := range value.([]media.Record) {
		user, err := h.userID(stringValue(row["user"]))
		deletion, ok := row["deletion"].(*media.Deletion)
		if err != nil || user != row["user"] || !ok || deletion == nil {
			log.Printf("Media cleanup will retry: %v %v", row["error"], err)
			continue
		}
		call, started := h.startMediaDeletion(x, user, deletion, false)
		if !started {
			continue
		}
		waiting.Go(func() {
			select {
			case <-ctx.Done():
			case <-call.done:
				if call.err != nil {
					log.Printf("Media cleanup will retry: %v", call.err)
				}
			}
		})
	}
	waiting.Wait()
	return nil
}

func (x *executionRuntime) reconcileMediaDeletions(ctx context.Context) error {
	h := x.handler
	users, err := storage.ReadDirectory(filepath.Join(h.root, "users"))
	if err != nil {
		return err
	}
	for _, entry := range users {
		user, err := h.userID(entry.Name())
		if !entry.IsDir() || err != nil || user != entry.Name() {
			continue
		}
		reply, err := x.providerRequest(ctx, user, j.New("command", "list"))
		if err != nil {
			return err
		}
		for _, value := range values(reply.Get("calls")) {
			call := objectValue(value)
			job := objectValue(objectValue(call.Get("input")).Get("job"))
			id := stringValue(job.Get("mediaDeletion"))
			if id == "" || job.Get("direct") != true || job.Get("id") != deletionJob(user, id).Get("id") || call.Get("status") != "done" {
				continue
			}
			_, err := h.mediaRun(ctx, user, "read-deletion", media.Record{"id": id})
			if os.IsNotExist(err) {
				// Canonical completion can precede a lost physical ACK. The
				// surviving provider still has the original accepted outcome.
				if err := x.acknowledgeProviders(ctx, job); err != nil {
					return err
				}
			} else if err != nil {
				log.Printf("Media cleanup receipt %s retained for repair: %v", id, err)
				if record := job.Get("mediaDeletionRecord"); record != nil {
					deletion, failure := media.ParseDeletion(plainMedia(record))
					if failure == nil && deletion.ID == id {
						h.startMediaDeletion(x, user, deletion, true)
					}
				}
			}
		}
	}
	return nil
}

func (h *Handler) startMediaCleanup() {
	h.mediaCleanupMu.Lock()
	defer h.mediaCleanupMu.Unlock()
	if h.mediaCleanupDone != nil || h.done.Err() != nil || h.servicesStopped.Load() {
		return
	}
	ctx, cancel := context.WithCancel(h.done)
	done := make(chan struct{})
	h.mediaCleanupCancel, h.mediaCleanupDone = cancel, done
	h.mediaCleanupEnabled.Store(true)
	h.mediaCleanupRestored.Store(true)
	go func() {
		defer close(done)
		timer := time.NewTicker(30 * time.Second)
		defer timer.Stop()
		var scans sync.WaitGroup
		defer scans.Wait()
		for {
			if ctx.Err() != nil {
				return
			}
			// A retained ACK can wait for repair indefinitely. Future scans
			// skip that active intent and keep independent work recoverable.
			scans.Go(func() {
				if err := h.restoreObservations(ctx); err != nil {
					if ctx.Err() == nil {
						log.Printf("Media cleanup observation will retry: %v", err)
					}
					return
				}
				if err := h.retryMediaDeletions(ctx); err != nil && ctx.Err() == nil {
					log.Printf("Media cleanup scan will retry: %v", err)
				}
			})
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
		}
	}()
}

func (h *Handler) stopMediaCleanup() {
	h.mediaCleanupMu.Lock()
	cancel, done := h.mediaCleanupCancel, h.mediaCleanupDone
	h.mediaCleanupEnabled.Store(false)
	h.mediaCleanupRestored.Store(true)
	if cancel != nil {
		cancel()
	}
	h.mediaCleanupMu.Unlock()
	if done != nil {
		<-done
	}
	h.mediaCleanupMu.Lock()
	if h.mediaCleanupDone == done {
		h.mediaCleanupCancel, h.mediaCleanupDone = nil, nil
	}
	h.mediaCleanupMu.Unlock()
}
