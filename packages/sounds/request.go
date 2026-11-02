package sounds

import (
	"context"
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
)

var publishers sync.Map

// Run executes a domain operation without the CLI transport envelope.
func Run(ctx context.Context, q *j.Object) (reply *j.Object) {
	reply = j.New()
	s := newStore(q)
	defer func() {
		if s.library != nil {
			reply.Set("libraryRoot", s.Root)
			reply.Set("library", j.New("path", s.library.Path, "id", s.library.ID))
		}
		if s.State != nil {
			reply.Set("state", s.State.value())
		}
		if p := recover(); p != nil {
			switch e := p.(type) {
			case domainError:
				reply.Set("error", e.message)
				reply.Set("status", e.status)
			case ioFailure:
				setError(reply, e.error)
			default:
				panic(p)
			}
		}
	}()
	var result any
	switch q.Get("op") {
	case "validate-playback":
		duration(q)
		newResolver(obj(q.Get("catalog")), true).validate(str(q.Get("sequence")))
	case "name":
		result = name(str(q.Get("value")))
	case "parse":
		result = parse(str(q.Get("sequence")))
	case "duration":
		result = duration(q)
	case "resolve":
		result = resolve(str(q.Get("sequence")), obj(q.Get("catalog")), q.Get("includeDisabled") == true, requestChoice(q))
	case "publish-loop":
		saved, published, err := s.publishLoop(obj(q.Get("plan")))
		result = saved
		if published {
			reply.Set("published", true)
		}
		if err != nil {
			setError(reply, err)
		}
	case "prepare-default":
		filename := str(q.Get("filename"))
		if strings.HasPrefix(filename, "sfx:") {
			plan := s.loopPlan(q.Copy().Merge(j.New("name", strings.TrimPrefix(filename, "sfx:"), "includeDisabled", true)))
			result = j.New("plan", plan, "result", plan.Get("result"))
		} else {
			result = j.New("result", s.savedAudio(filename))
		}
	case "saved-audio":
		result = s.savedAudio(str(q.Get("filename")))
	case "prepare-render":
		result = s.renderPlan(q)
	case "render-file":
		saved, published, err := s.renderFile(ctx, obj(q.Get("plan")))
		result = saved
		if published {
			reply.Set("published", true)
		}
		if err != nil {
			setError(reply, err)
		}
	case "discard-performance":
		discardPerformance(obj(q.Get("plan")))
	case "render":
		result = s.render(ctx, obj(q.Get("plan")))
	case "prepare-loop":
		result = s.loopPlan(q)
	case "load":
		result = s.load()
	case "context":
		result = s.context()
	case "available":
		result = s.available()
	case "recording-path":
		s.load()
		result = s.recordingPath(str(q.Get("id")))
	case "prepare-save":
		result = s.prepare(q.Get("value"), nil)
	case "preview":
		result = s.prepare(q.Get("value"), q.Get("sequence")).Get("result")
	case "publish":
		key, _ := filepath.Abs(filepath.Join(s.User, "sound-library.json"))
		lock, _ := publishers.LoadOrStore(key, &sync.Mutex{})
		mutex := lock.(*sync.Mutex)
		mutex.Lock()
		defer mutex.Unlock()
		saved, published, err := s.publish(obj(q.Get("plan")))
		result = saved
		if published {
			reply.Set("published", true)
		}
		if err != nil {
			setError(reply, err)
		}
	case "confirm":
		s.state()
		must(storage.ConfirmPublication(s.State.Path))
	default:
		fail(400, "Unknown sounds operation")
	}
	reply.Set("result", result)
	return reply
}
func setError(reply *j.Object, err error) {
	reply.Set("error", err.Error())
	var input domainError
	if errors.As(err, &input) {
		reply.Set("status", input.status)
	} else {
		reply.Set("retryable", true)
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		reply.Set("errno", -int(errno))
	}
}
func Handle(ctx context.Context, data []byte) []byte {
	envelope, err := j.Decode(data)
	if err != nil {
		return j.Encode(j.New("id", nil, "reply", j.New("value", j.New("error", "Invalid sounds request", "status", 400))))
	}
	e := obj(envelope)
	q := obj(e.Get("request"))
	restored, err := j.DecodeSpecialNumbers(q, arr(q.Get("numbers")))
	if err != nil {
		return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", j.New("error", err.Error(), "status", 400))))
	}
	safe, numbers := j.EncodeSpecialNumbers(Run(ctx, obj(restored)))
	obj(safe).Set("numbers", numbers)
	return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", safe)))
}
