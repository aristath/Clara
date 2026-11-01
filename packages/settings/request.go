package settings

import (
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"sync"
	"syscall"
)

var writers = struct {
	sync.Mutex
	paths map[string]*sync.Mutex
}{paths: map[string]*sync.Mutex{}}

func writer(path string) *sync.Mutex {
	writers.Lock()
	defer writers.Unlock()
	if writers.paths[path] == nil {
		writers.paths[path] = &sync.Mutex{}
	}
	return writers.paths[path]
}

func (s *store) operation(q *j.Object) any {
	switch text(q.Get("op")) {
	case "parse-device":
		return parseDevice([]byte(text(q.Get("text"))))
	case "validate-device":
		return validateDevice(q.Get("value"), s.Microphones)
	case "validate-user":
		return validateUser(q.Get("value"), s.Workspace)
	case "load-device":
		return deviceFrom(object(s.load("device")))
	case "load-user":
		return userFrom(s.load("user"), s.Workspace)
	case "load":
		return deviceFrom(object(s.load("device"))).Merge(userFrom(s.load("user"), s.Workspace))
	case "read-device":
		return s.load("device")
	case "save-device":
		return s.saveDevice(q.Get("value"), false)
	case "save-editor":
		return s.saveDevice(q.Get("value"), true)
	case "set-subconscious":
		return s.setSubconscious(q.Get("value"))
	case "save-user":
		return s.saveUser(q.Get("value"))
	case "write-device":
		value := parseDevice(j.Encode(q.Get("value")))
		s.readRecord("device", true)
		return s.stage("device", value, nil)
	case "confirm":
		kind := text(q.Get("kind"))
		st, err := s.state(kind)
		if err != nil {
			panicStorage(err)
		}
		if err = storage.ConfirmPublication(st.Target); err != nil {
			panicStorage(err)
		}
		return nil
	default:
		fail("Unknown settings operation")
		return nil
	}
}
func Run(q *j.Object) *j.Object {
	s := &store{DevicePath: text(q.Get("devicePath")), UserPath: text(q.Get("userPath")), Workspace: text(q.Get("workspace")), Microphones: int(number(q.Get("microphones"))), states: map[string]*recordState{}, before: map[string]any{}, write: storage.WriteFile}
	for _, v := range array(q.Get("states")) {
		st := stateFrom(object(v))
		s.states[st.Path] = st
	}
	var result any
	var err error
	published := false
	if q.Get("op") == "publish" {
		plan := object(q.Get("plan"))
		// Authorized aliases of one record share its publication lock.
		lock := writer(text(object(plan.Get("state")).Get("target")))
		lock.Lock()
		result, published, err = s.publish(plan)
		lock.Unlock()
	} else {
		result, err = evaluate(func() any { return s.operation(q) })
	}
	reply := j.New("result", result)
	if s.plan != nil && err == nil {
		reply.Set("plan", s.plan)
	}
	states := []any{}
	for _, st := range s.states {
		states = append(states, stateValue(st))
	}
	reply.Set("states", states)
	if err != nil {
		reply.Set("error", err.Error())
		var errno syscall.Errno
		if errors.As(err, &errno) {
			reply.Set("errno", -int(errno))
		}
		var input inputError
		if errors.As(err, &input) {
			reply.Set("inputError", true)
		}
		if q.Get("op") == "publish" || q.Get("op") == "confirm" {
			reply.Set("retryable", !errors.As(err, &input) && !errors.Is(err, errConflict) && !errors.Is(err, syscall.ENAMETOOLONG) && !errors.Is(err, os.ErrInvalid))
		}
	}
	if published {
		reply.Set("published", true)
	}
	return reply
}
func Handle(input []byte) []byte {
	value, err := j.Decode(input)
	if err != nil {
		return j.Encode(j.New("id", nil, "reply", j.New("value", j.New("error", "Invalid settings request"))))
	}
	e := object(value)
	q := object(e.Get("request"))
	if q == nil {
		return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", j.New("error", "Invalid settings request"))))
	}
	restored, err := j.DecodeSpecialNumbers(q, array(q.Get("numbers")))
	if err != nil {
		return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", j.New("error", err.Error()))))
	}
	reply := Run(object(restored))
	safe, numbers := j.EncodeSpecialNumbers(reply)
	object(safe).Set("numbers", numbers)
	return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", safe)))
}
