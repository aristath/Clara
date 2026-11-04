package identity

import (
	"encoding/json"
	"errors"
	"fmt"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"syscall"
	"time"
)

type Request struct {
	Domain      string `json:"domain"`
	Op          string `json:"op"`
	UsersRoot   string `json:"usersRoot"`
	DefaultUser string `json:"defaultUser"`
	User        string `json:"user"`
	Now         *int64 `json:"now"`
	Target      string `json:"target"`
	Mode        string `json:"mode"`
	Content     any    `json:"content"`
	Expected    any    `json:"expected"`
	Version     any    `json:"version"`
	Force       bool   `json:"force"`
	Definition  any    `json:"definition"`
	SeedPath    string `json:"seedPath"`
	Path        string `json:"path"`
	Write       bool   `json:"write"`
	Profile     string `json:"profile"`
	Action      string `json:"action"`
	Plan        *Plan  `json:"plan"`
	Recovering  bool   `json:"recovering"`
}
type Reply struct {
	Result    any      `json:"result"`
	Warnings  []string `json:"warnings,omitempty"`
	Error     string   `json:"error,omitempty"`
	Code      string   `json:"code,omitempty"`
	Errno     *int     `json:"errno,omitempty"`
	Published bool     `json:"published,omitempty"`
	Retryable bool     `json:"retryable,omitempty"`
}

func integer(value any, name string) (int64, error) {
	// Native callers and JSON requests use the same normalization.
	switch n := value.(type) {
	case int:
		value = float64(n)
	case int64:
		value = float64(n)
	}
	if n, ok := j.Number(value).(float64); ok && validNumber(n) {
		return int64(n), nil
	}
	return 0, fmt.Errorf("%s must be a non-negative whole number; the supplied value could not be understood", name)
}

// Retrying the same input cannot shorten a name or repair an invalid path.
// Permission, capacity and availability failures can recover without changing it.
func requiresInputChange(err error) bool {
	return errors.Is(err, syscall.ENAMETOOLONG) || errors.Is(err, syscall.EINVAL)
}

func Run(q Request) Reply {
	s := &Store{UsersRoot: q.UsersRoot, User: q.User, DefaultUser: q.DefaultUser, Now: time.Now().UnixMilli()}
	if q.Now != nil {
		s.Now = *q.Now
	}
	var value any
	var err error
	var published bool
	if s.UsersRoot == "" || s.User == "" || s.DefaultUser == "" {
		err = errors.New("Identity root and user context are required")
	} else {
		switch q.Op {
		case "owner":
			value, err = s.Owner(q.Target, s.User)
		case "directory":
			value, err = s.Directory(q.Target, s.User)
		case "next":
			value, err = s.Next(q.Target, s.User)
		case "read":
			value, err = s.Read(q.Target, s.User)
		case "list":
			value, err = s.List(q.Target, s.User)
		case "get":
			value = s.Get(q.Target, s.User)
		case "load":
			mode := q.Mode
			if mode == "" {
				mode = "chat"
			}
			value = s.Load(s.User, mode)
		case "snapshot":
			value, err = s.Snapshot(s.User)
		case "access":
			err = s.CheckAccess(q.Path, q.Write, q.Profile)
		case "prepare":
			value, err = s.Prepare(q)
		case "publish":
			value, published, err = s.Publish(q.Plan, q.Recovering)
		default:
			err = fmt.Errorf("Unknown identity operation %s", q.Op)
		}
	}
	r := Reply{Result: value, Warnings: s.Warnings, Published: published}
	if err != nil {
		r.Error = err.Error()
		var domain *Error
		if errors.As(err, &domain) {
			r.Code = domain.Code
		}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			n := -int(errno)
			r.Errno = &n
		}
		if (q.Op == "prepare" || q.Op == "publish") && !published && requiresInputChange(err) {
			r.Code = "IDENTITY_INPUT"
			r.Error += ". Correct the filename or path and save again; the existing identity was preserved."
		}
		// Prepared work stays pending through filesystem failures. Invalid
		// requests and known competing revisions still return actionable errors.
		r.Retryable = r.Published || (q.Op == "prepare" || q.Op == "publish") && r.Code == "IDENTITY_STORAGE_UNAVAILABLE"
		if q.Op == "publish" && !errors.Is(err, os.ErrExist) && !requiresInputChange(err) {
			var pathErr *os.PathError
			var linkErr *os.LinkError
			r.Retryable = r.Retryable || r.Published ||
				errors.As(err, &pathErr) || errors.As(err, &linkErr) || errors.As(err, &errno)
		}
	}
	return r
}
func Handle(input []byte) (output []byte) {
	var e struct {
		ID      json.RawMessage `json:"id"`
		Request Request         `json:"request"`
	}
	encode := func(r Reply) []byte {
		b, _ := json.Marshal(map[string]any{"id": e.ID, "reply": map[string]any{"value": r}})
		return b
	}
	defer func() {
		if p := recover(); p != nil {
			output = encode(Reply{Error: fmt.Sprint(p)})
		}
	}()
	if err := json.Unmarshal(input, &e); err != nil {
		return encode(Reply{Error: err.Error()})
	}
	if e.Request.Domain == "presence" {
		return handlePresence(input, e.ID)
	}
	if e.Request.Domain == "soul-proposal" {
		return handleSoulProposal(input, e.ID)
	}
	return encode(Run(e.Request))
}
