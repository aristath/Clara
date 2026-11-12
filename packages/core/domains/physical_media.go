package domains

import (
	"context"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"

	conversations "github.com/aristath/go-conversations"
	media "github.com/aristath/go-media"
	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The original physical receipt retains only the current admitted child and its
// workspace. A lost Core observer cleans these exact identities, never replays
// a codec, and cannot leave cleanup to a retired Node client.
func (p *ExecutionProvider) physicalMedia(ctx context.Context, effect *j.Object, call *physicalCall) *j.Object {
	var mu sync.Mutex
	pid := 0
	birth, workspace := "", ""
	call.setControl(func(control *j.Object) (any, error) {
		if control.Get("type") == "observe" {
			return nil, nil
		}
		if control.Get("type") != "codec-handle" {
			return nil, errors.New("Unknown codec control")
		}
		mu.Lock()
		defer mu.Unlock()
		if control.Get("event") == "workspace" {
			workspace = stringValue(control.Get("workspace"))
		}
		if control.Get("event") == "started" {
			pid = int(contextNumber(control.Get("pid")))
			birth = stringValue(control.Get("birth"))
		}
		return true, nil
	})
	cleanup := func() error {
		mu.Lock()
		defer mu.Unlock()
		if pid > 0 {
			if err := process.Cleanup(pid, birth); err != nil {
				return err
			}
		}
		if workspace != "" {
			return media.CleanupWorkspace(workspace)
		}
		return nil
	}
	call.retain(cleanup)
	value, err := p.effect(ctx, "mediaCodec", call.user, j.New("physicalId", p.id+":"+call.id, "request", effect.Get("request")))
	warning := ""
	for {
		problem := cleanup()
		if problem == nil {
			break
		}
		if warning != problem.Error() {
			warning = problem.Error()
			log.Printf("Original codec cleanup retained: %v", problem)
		}
		time.Sleep(250 * time.Millisecond)
	}
	if err != nil {
		return physicalFailure(&conversations.JobOutcomeUnknown{Err: err})
	}
	reply := objectValue(value)
	if reply == nil || !reply.Has("value") && !reply.Has("failure") {
		return physicalFailure(&conversations.JobOutcomeUnknown{Err: errors.New("Media codec returned no accepted outcome")})
	}
	return reply
}

func physicalMediaDelete(ctx context.Context, effect *j.Object) *j.Object {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, stringValue(effect.Get("url")), nil)
	if err != nil {
		return physicalFailure(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		if cause := context.Cause(ctx); cause != nil {
			err = cause
		}
		return physicalFailure(err)
	}
	// The predecessor cancelled the unused body rather than waiting for it.
	_ = response.Body.Close()
	return j.New("value", j.New("status", response.StatusCode))
}
