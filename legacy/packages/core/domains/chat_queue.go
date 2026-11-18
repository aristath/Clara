package domains

import (
	"context"
	"errors"
	"log"
	"path/filepath"
	"slices"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

// The queue itself remains in each canonical chat. These are only live claims,
// profile wakeups and the one dispatch timer around the existing queue planner.
type chatQueue struct {
	h            *Handler
	ctx          context.Context
	cancel       context.CancelFunc
	mu           sync.Mutex
	users        []string
	dispatching  map[string]chan struct{}
	workers      map[string]bool
	profilesRead bool
	wake         chan struct{}
	done         chan struct{}
}

func (q *chatQueue) addUser(user string) {
	q.mu.Lock()
	if !slices.Contains(q.users, user) {
		q.users = append(q.users, user)
		q.h.chatQueueVersion.Add(1)
	}
	q.mu.Unlock()
	q.signal()
}

func (q *chatQueue) signal() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *chatQueue) run() {
	defer close(q.done)
	timer := time.NewTicker(time.Second)
	defer timer.Stop()
	for {
		q.dispatch()
		select {
		case <-q.ctx.Done():
			return
		case <-timer.C:
		case <-q.wake:
		}
	}
}

func (q *chatQueue) dispatch() {
	if q.ctx.Err() != nil {
		return
	}
	if !q.profilesRead && q.h.executionProfiles != nil {
		profiles, err := q.h.executionProfiles(q.ctx)
		if err != nil {
			log.Printf("Chat queue profile recovery will retry: %v", err)
		} else {
			for _, user := range profiles {
				q.addUser(stringValue(user))
			}
			q.profilesRead = true
		}
	}
	if err := q.h.rememberObservations(q.ctx); err != nil {
		log.Printf("Chat queue source recovery will retry: %v", err)
		return
	}
	q.mu.Lock()
	users := append([]string{}, q.users...)
	q.mu.Unlock()
	for _, user := range users {
		q.dispatchProfile(user)
	}
}

func (q *chatQueue) dispatchProfile(user string) <-chan struct{} {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.ctx.Err() != nil {
		return q.done
	}
	if done := q.dispatching[user]; done != nil {
		return done
	}
	done := make(chan struct{})
	q.dispatching[user] = done
	go q.dispatchUser(user, done)
	return done
}

func (q *chatQueue) dispatchUser(user string, done chan struct{}) {
	defer func() {
		q.mu.Lock()
		delete(q.dispatching, user)
		close(done)
		q.mu.Unlock()
	}()
	if q.ctx.Err() != nil {
		return
	}
	fields := j.New("directory", filepath.Join(q.h.root, "users", user, "chats"), "userId", user)
	value, err := q.h.conversationState("queue", fields.Copy().Merge(j.New("command", "candidates")))
	if err != nil {
		log.Printf("Chat queue discovery deferred for %s: %v", user, err)
		return
	}
	candidates := objectValue(value)
	for _, value := range values(candidates.Get("errors")) {
		item := objectValue(value)
		log.Printf("Chat queue deferred for %s/%s: %s", user, item.Get("id"), item.Get("error"))
	}
	for _, value := range values(candidates.Get("ids")) {
		session := stringValue(value)
		key := user + ":" + session
		q.mu.Lock()
		start := q.ctx.Err() == nil && !q.workers[key]
		if start {
			q.workers[key] = true
		}
		q.mu.Unlock()
		if start {
			q.dispatchSession(user, session, key)
		}
	}
}

func (h *Handler) notifyChatQueue(user, session string, finalized bool) error {
	result := j.New("changed", []any{session})
	if finalized {
		result.Set("finalized", []any{session})
	}
	_, err := h.callback(h.done, "conversationChanges", user, j.New("fields", j.New("directory", filepath.Join(h.root, "users", user, "chats"), "sessionId", session), "result", result))
	return err
}

func (q *chatQueue) dispatchSession(user, session, key string) {
	claim, err := q.admit(user, session)
	if err != nil || claim == nil {
		q.mu.Lock()
		delete(q.workers, key)
		q.mu.Unlock()
		if err != nil && q.ctx.Err() == nil {
			log.Printf("Chat queue dispatch deferred for %s/%s: %v", user, session, err)
		}
		return
	}
	go func() {
		settled, err := q.finish(user, session, claim)
		q.mu.Lock()
		delete(q.workers, key)
		q.mu.Unlock()
		if err != nil && q.ctx.Err() == nil {
			log.Printf("Chat queue completion deferred for %s/%s: %v", user, session, err)
		}
		if settled && q.ctx.Err() == nil {
			q.signal()
		}
	}()
}

func (q *chatQueue) admit(user, session string) (*j.Object, error) {
	if q.ctx.Err() != nil {
		return nil, nil
	}
	// Settle observations from a replaced model owner before checking busy.
	// Otherwise a restored running flag can prevent the queue reaching start.
	if _, err := q.h.chatExecutionOwner(q.ctx, user, j.New()); err != nil {
		return nil, err
	}
	fields := j.New("directory", filepath.Join(q.h.root, "users", user, "chats"), "sessionId", session, "userId", user)
	if err := q.h.recoverChatQueueSession(user, fields); err != nil {
		return nil, err
	}
	running, err := q.h.liveRuns.Lookup(user, session, "")
	if err != nil {
		return nil, err
	}
	record, err := q.h.conversationRead(fields, "store-session")
	if err != nil || record == nil {
		return nil, err
	}
	locked, err := q.h.conversationState("privacy", fields.Copy().Merge(j.New("command", "locked", "row", record)))
	if err != nil {
		return nil, err
	}
	settings := q.h.setting(user, "load-device", nil)
	if settings.Has("error") {
		return nil, errors.New(stringValue(settings.Get("error")))
	}
	value, err := q.h.jobCall(user, "queuePlan", j.New("sessionId", session, "running", running.Get("status") == "running", "locked", locked, "privateEnabled", objectValue(settings.Get("result")).Get("subconsciousEnabled") != false))
	if err != nil {
		return nil, err
	}
	plan := objectValue(value)
	claim := objectValue(plan.Get("run"))
	if claim == nil {
		return nil, nil
	}
	if err := q.h.notifyChatQueue(user, session, plan.Get("notifyMessage") == true); err != nil {
		return nil, err
	}
	_, err = q.h.startPersistentChat(q.ctx, user, stringValue(claim.Get("runId")), objectValue(claim.Get("body")))
	if err != nil {
		return nil, err
	}
	return claim, nil
}

func (q *chatQueue) finish(user, session string, claim *j.Object) (bool, error) {
	fields := j.New("directory", filepath.Join(q.h.root, "users", user, "chats"), "sessionId", session, "userId", user)
	id := stringValue(claim.Get("runId"))
	if err := q.h.waitChatRun(q.h.done, user, id); err != nil {
		return false, err
	}
	state, err := q.h.liveRuns.Snapshot(user, id)
	if err != nil {
		return false, err
	}
	// Lost Go model handles are recovered from canonical queue/job records by
	// the next owner. They are not failed by a disappearing observer.
	if state == nil || !containsString([]string{"done", "cancelled", "error"}, stringValue(state.Get("status"))) {
		return false, nil
	}
	for {
		_, err = q.h.conversationState("queue", fields.Copy().Merge(j.New("command", "finish", "id", claim.Get("queueId"), "runId", id, "status", state.Get("status"), "error", state.Get("error"))))
		if err == nil {
			err = q.h.notifyChatQueue(user, session, false)
		}
		if err == nil {
			return true, nil
		}
		if err := executionPause(q.h.done, 250*time.Millisecond, nil); err != nil {
			return false, err
		}
	}
}
