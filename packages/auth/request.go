package auth

import (
	"errors"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

var requests sync.Mutex

func (s *store) operation(q *j.Object) (any, error) {
	op := text(q.Get("op"))
	switch op {
	case "confirm":
		path, err := storage.CanonicalWritePath(filepath.Join(s.Shared, "security.initialized"))
		if err != nil {
			return nil, err
		}
		return nil, storage.ConfirmPublication(path)
	case "login":
		return s.login(q)
	case "updateProfile":
		return s.updateProfile(q)
	case "ensureUserDir":
		user, err := requireUser(q.Get("user"))
		if err != nil {
			return nil, err
		}
		path := filepath.Join(s.Users, user)
		return path, storage.MkdirAll(path, 0777)
	case "profiles":
		profiles, err := s.profiles()
		if err != nil {
			return nil, err
		}
		for i, p := range profiles {
			profiles[i] = object(p).Without("pinHash", "pinSalt")
		}
		return profiles, nil
	case "details":
		user, err := requireUser(q.Get("user"))
		if err != nil {
			return nil, err
		}
		p, err := s.profile(user)
		return details(p), err
	case "createProfile":
		id, err := requireUser(q.Get("user"))
		if err != nil {
			return nil, err
		}
		if id == "clara" {
			return nil, errors.New("That user id is reserved for Clara's internal state")
		}
		name := j.Trim(text(q.Get("label")))
		if name == "" {
			name = id
		}
		profiles, err := s.profiles()
		if err != nil {
			return nil, err
		}
		result := j.New("id", id, "label", name)
		for _, row := range profiles {
			if object(row).Get("id") == id {
				return result, nil
			}
		}
		return result, s.stage("users", j.New("users", append(profiles, j.New("id", id, "label", name))))
	case "saveProfiles":
		existing, err := s.profiles()
		if err != nil {
			return nil, err
		}
		rows, ok := q.Get("profiles").([]any)
		if !ok {
			return nil, errors.New("Profiles must be an array")
		}
		byID := map[string]*j.Object{}
		for _, v := range existing {
			p := object(v)
			byID[text(p.Get("id"))] = p
		}
		next := []any{}
		for _, v := range rows {
			p := object(v)
			if p == nil {
				return nil, errors.New("Profile must be an object")
			}
			n := j.New()
			if current := byID[text(p.Get("id"))]; current != nil {
				n = current.Copy()
			}
			n.Set("id", p.Get("id"))
			n.Set("label", p.Get("label"))
			next = append(next, n)
		}
		return nil, s.stage("users", j.New("users", next))
	case "secret":
		record, err := s.load("auth")
		if err != nil {
			return nil, err
		}
		secret := record.Get("secret")
		if secret != nil {
			return secret, nil
		}
		secret = token(32)
		record.Set("secret", secret)
		record.Set("secretUpdatedAt", s.Now)
		record.Set("revision", number(record.Get("revision"))+1)
		return secret, s.stage("auth", record)
	case "registerDevice", "repairDevice", "getDevice", "listDevices", "findDeviceByPubkey", "deviceBinding", "revokeDevice", "revokeDeviceByPubkey", "revokeAllDevices", "touchLastSeen":
		return s.device(op, q)
	default:
		return nil, errors.New("Unknown authentication operation")
	}
}
func Run(q *j.Object) *j.Object {
	requests.Lock()
	defer requests.Unlock()
	root := text(q.Get("root"))
	s := &store{Root: root, Shared: filepath.Join(root, "shared"), Users: filepath.Join(root, "users"), DefaultUser: text(q.Get("defaultUser")), Now: float64(time.Now().UnixMilli()), write: storage.WriteFile}
	if q.Has("now") {
		s.Now = number(q.Get("now"))
	}
	if q.Has("sharedRoot") {
		s.Shared = text(q.Get("sharedRoot"))
	}
	if q.Has("usersRoot") {
		s.Users = text(q.Get("usersRoot"))
	}
	state := object(q.Get("state"))
	s.SecurityKnown = state.Get("securityKnown") == true
	s.ProfilesKnown = state.Get("profilesKnown") == true
	var result any
	var err error
	var mobile *mobileFlow
	pending := false
	if root == "" || s.DefaultUser == "" {
		err = errors.New("Authentication root and default user are required")
	} else if q.Get("op") == "mobile" {
		mobile = newMobile(q)
		result, err = s.mobileOperation(q, mobile)
	} else if q.Get("op") == "ensureUserDir" {
		// Directory creation is independent of browser credential availability.
		result, err = s.operation(q)
	} else {
		err = s.checkDirectory(object(state.Get("directory")))
		if err == nil {
			if q.Get("op") == "publish" {
				result, pending, err = s.publish(object(q.Get("plan")))
			} else {
				result, err = s.operation(q)
			}
		}
		if s.Directory == nil {
			if e := s.snapshot(); e != nil && err == nil {
				err = e
			}
		}
	}
	reply := j.New("result", result, "state", j.New("directory", directoryValue(s.Directory), "securityKnown", s.SecurityKnown, "profilesKnown", s.ProfilesKnown))
	if mobile != nil {
		reply.Set("mobile", mobile.changes)
	}
	if err == nil && s.plan != nil {
		s.plan.Set("result", result)
		reply.Set("plan", s.plan)
	}
	if err != nil {
		reply.Set("error", err.Error())
		var problem *mobileProblem
		if errors.As(err, &problem) {
			reply.Set("status", problem.status)
		}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			reply.Set("errno", -int(errno))
		}
		if (q.Get("op") == "publish" || q.Get("op") == "confirm") && !errors.Is(err, errStateChanged) && !errors.Is(err, errInvalidPlan) {
			reply.Set("retryable", !errors.Is(err, os.ErrInvalid) && !errors.Is(err, syscall.ENAMETOOLONG))
		}
	}
	if s.Confirm {
		reply.Set("confirm", true)
	}
	if pending {
		reply.Set("pending", true)
	}
	if len(s.Warnings) > 0 {
		a := []any{}
		for _, v := range s.Warnings {
			a = append(a, v)
		}
		reply.Set("warnings", a)
	}
	return reply
}
func Handle(input []byte) []byte {
	envelope, err := j.Decode(input)
	if err != nil {
		return j.Encode(j.New("id", nil, "reply", j.New("value", j.New("error", "Invalid authentication request"))))
	}
	e := object(envelope)
	if e == nil || object(e.Get("request")) == nil {
		return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", j.New("error", "Invalid authentication request"))))
	}
	return j.Encode(j.New("id", e.Get("id"), "reply", j.New("value", Run(object(e.Get("request"))))))
}
