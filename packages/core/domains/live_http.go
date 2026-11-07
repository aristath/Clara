package domains

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func liveHTTPPath(r *http.Request) bool {
	path := r.URL.Path
	if _, ok := mediaItemID(path, "/api/runs/"); ok {
		path = "/api/runs/[id]"
	}
	switch r.Method + " " + path {
	case "GET /api/chat", "DELETE /api/chat", "GET /api/activity/stream", "GET /api/runs", "GET /api/runs/[id]":
		return true
	}
	return r.URL.Path == "/_clara/live/run" || r.URL.Path == "/_clara/live/activity" ||
		r.URL.Path == "/api/activity/stream" || r.URL.Path == "/api/runs" || strings.HasPrefix(r.URL.Path, "/api/runs/") || r.URL.Path == "/api/chat" && (r.Method == "GET" || r.Method == "DELETE")
}

func (h *Handler) liveHTTP(w http.ResponseWriter, r *http.Request, user string, owner bool) {
	private := r.URL.Path == "/_clara/live/run" || r.URL.Path == "/_clara/live/activity"
	if private {
		if !owner {
			jsonResponse(w, 401, j.New("message", "Login required"))
			return
		}
		var err error
		user, err = h.userID(r.URL.Query().Get("user"))
		if err != nil {
			jsonResponse(w, 400, j.New("message", err.Error()))
			return
		}
	} else if user == "" {
		jsonResponse(w, 401, j.New("message", "Login required"))
		return
	}
	if r.Method != "GET" && !(r.URL.Path == "/api/chat" && r.Method == "DELETE") {
		jsonResponse(w, 405, j.New("message", "Method not allowed"))
		return
	}
	if r.URL.Path == "/api/activity/stream" || r.URL.Path == "/_clara/live/activity" {
		h.activityHTTP(w, r, user, private)
		return
	}
	if err := h.restoreObservations(r.Context()); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	if r.URL.Path == "/api/runs" || strings.HasPrefix(r.URL.Path, "/api/runs/") {
		value, err := h.runViewRequest(r.Context(), r, user)
		if err == nil {
			err = h.rememberObservations(r.Context())
		}
		if err != nil {
			status := 503
			var denied failure
			if errors.As(err, &denied) {
				status = denied.status
			}
			jsonResponse(w, status, j.New("message", err.Error()))
		} else {
			jsonResponse(w, 200, value)
		}
		return
	}
	if private {
		h.runHTTP(w, r, user, r.URL.Query().Get("id"), r.URL.Query().Get("events") != "1", liveAfter(r))
		return
	}
	if r.Method == "GET" {
		if _, err := h.liveRuns.Cleanup(r.Context(), float64(time.Now().UnixMilli())); err != nil {
			jsonResponse(w, 503, j.New("message", err.Error()))
			return
		}
	}
	run, err := h.selectLiveChat(user, r.URL.Query().Get("sessionId"), r.URL.Query().Get("runId"), r.URL.Query().Get("includeRecent") == "1")
	if err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	if run == nil {
		if r.Method == "DELETE" {
			w.WriteHeader(404)
		} else {
			w.WriteHeader(204)
		}
		return
	}
	if session := stringValue(run.Get("sessionId")); session != "" {
		fields := j.New("directory", filepath.Join(h.root, "users", user, "chats"), "userId", user, "sessionId", session)
		value, err := h.conversationRead(fields, "store-session")
		if err != nil {
			jsonResponse(w, 503, j.New("message", err.Error()))
			return
		}
		if value == nil {
			if r.Method == "DELETE" {
				w.WriteHeader(404)
			} else {
				w.WriteHeader(204)
			}
			return
		}
		if r.Method == "GET" {
			if err := h.conversationUnlocked(fields, objectValue(value)); err != nil {
				status := 503
				var denied failure
				if errors.As(err, &denied) {
					status = denied.status
				}
				jsonResponse(w, status, j.New("message", err.Error()))
				return
			}
		}
	}
	if r.Method == "DELETE" {
		reply := h.liveRuns.Call(r.Context(), j.New("command", "abort", "userId", user, "id", run.Get("id")))
		if reply.Has("error") {
			jsonResponse(w, 503, j.New("message", reply.Get("error")))
		} else if reply.Get("value") != true {
			w.WriteHeader(404)
		} else {
			go h.cancelLiveRunJobs(user, stringValue(run.Get("id")))
			w.WriteHeader(204)
		}
		return
	}
	if err := h.rememberObservations(r.Context()); err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	h.runHTTP(w, r, user, stringValue(run.Get("id")), false, liveAfter(r))
}

func liveAfter(r *http.Request) int {
	after := -1
	if raw := r.URL.Query().Get("afterEventIndex"); j.Trim(raw) != "" {
		if value, ok := liveInteger(raw); ok && value >= 0 {
			after = int(value)
		}
	}
	return after
}

func (h *Handler) selectLiveChat(user, session, id string, recent bool) (*j.Object, error) {
	reply := h.liveViewRead(user, j.New("command", "lookup", "sessionId", session, "id", id, "recent", recent))
	if reply.Has("error") {
		return nil, fmt.Errorf("%s", reply.Get("error"))
	}
	return objectValue(reply.Get("result")), nil
}

func (h *Handler) runHTTP(w http.ResponseWriter, r *http.Request, user, id string, states bool, after int) {
	state, wake, leave, err := h.liveRuns.Watch(user, id)
	if err != nil {
		jsonResponse(w, 503, j.New("message", err.Error()))
		return
	}
	defer leave()
	if state == nil {
		w.WriteHeader(204)
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Clara-Chat-Liveness", "1")
	w.Header().Set("X-Chat-Run-Id", id)
	w.Header().Set("X-Assistant-Message-Id", j.String(state.Get("assistantMessageId")))
	w.Header().Set("X-Chat-Original-Assistant-Message-Id", j.String(state.Get("rootAssistantMessageId")))
	if _, err := w.Write([]byte("\n")); err != nil {
		return
	}
	controller := http.NewResponseController(w)
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	version := float64(-1)
	for {
		if states {
			if current := contextNumber(state.Get("version")); current > version {
				if _, err := w.Write(append(j.Encode(state), '\n')); err != nil {
					return
				}
				version = current
			}
		} else {
			events := values(state.Get("streamEvents"))
			for index := max(0, after+1); index < len(events); index++ {
				event := objectValue(events[index]).Copy().Merge(j.New("eventIndex", index))
				if _, err := w.Write(append(j.Encode(event), '\n')); err != nil {
					return
				}
				after = index
			}
		}
		if state.Get("status") != "running" {
			if !states {
				_, _ = w.Write([]byte("{\"type\":\"stream_end\"}\n"))
			}
			_ = controller.Flush()
			return
		}
		if err := controller.Flush(); err != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-h.done.Done():
			return
		case <-ticker.C:
			if _, err := w.Write([]byte("\n")); err != nil {
				return
			}
		case <-wake:
		}
		state, err = h.liveRuns.Snapshot(user, id)
		if err != nil || state == nil {
			return
		}
	}
}

func (h *Handler) activityHTTP(w http.ResponseWriter, r *http.Request, user string, native bool) {
	raw := r.URL.Query().Get("since")
	if !r.URL.Query().Has("since") {
		raw = r.Header.Get("Last-Event-ID")
	}
	since := activityCursor(raw)
	var sub *activitySubscription
	if id := r.URL.Query().Get("subscription"); native && id != "" {
		sub = h.activity.subscription(user, id)
		if sub == nil {
			jsonResponse(w, 404, j.New("message", "Activity subscription is unavailable"))
			return
		}
		h.activity.mu.Lock()
		sub.cursor = sub.ack
		h.activity.mu.Unlock()
	} else {
		sub = h.activity.subscribe(user, &since)
	}
	defer func() {
		// An internal observer reconnects with its unacknowledged cursor.
		// Only an explicit completed drain or owner exit retires it.
		if !sub.internal || sub.drained() {
			sub.close()
		}
	}()
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	if native {
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	} else {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte(": connected\n\n"))
	}
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	controller := http.NewResponseController(w)
	for {
		for _, value := range sub.drain() {
			event := objectValue(value)
			var err error
			if native {
				_, err = w.Write(append(j.Encode(event), '\n'))
			} else {
				_, err = fmt.Fprintf(w, "id: %v\nevent: %s\ndata: %s\n\n", event.Get("seq"), event.Get("type"), j.Encode(event))
			}
			if err != nil {
				return
			}
		}
		if err := controller.Flush(); err != nil {
			return
		}
		if sub.drained() {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-h.done.Done():
			return
		case <-ticker.C:
			if native {
				_, _ = w.Write([]byte("\n"))
			} else {
				_, _ = w.Write([]byte(": heartbeat\n\n"))
			}
		case <-sub.wake:
		}
	}
}

func (h *Handler) cancelLiveRunJobs(user, run string) {
	for {
		if err := h.cancelLiveRunJobsOnce(user, run); err == nil {
			return
		} else {
			log.Printf("Chat run %s job cancellation will retry: %v", run, err)
		}
		select {
		case <-h.done.Done():
			return
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (h *Handler) cancelLiveRunJobsOnce(user, run string) error {
	h.executionMu.Lock()
	x := h.execution
	h.executionMu.Unlock()
	if x == nil {
		return nil
	}
	jobs, err := x.jobCall(user, "listMetadata", []any{"queued", "running", "pending"})
	if err != nil {
		return err
	}
	profile, err := x.profile(user)
	if err != nil {
		return err
	}
	for _, value := range values(jobs) {
		job := objectValue(value)
		if objectValue(job.Get("owner")).Get("runId") == run {
			if _, err := profile.Cancel(h.done, stringValue(job.Get("id"))); err != nil {
				return err
			}
		}
	}
	return nil
}
