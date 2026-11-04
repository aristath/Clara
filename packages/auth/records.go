// Package auth owns Clara's durable browser credentials, profiles and paired devices.
package auth

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

type store struct {
	Directory                        *storage.DirectoryIdentity
	SecurityKnown, ProfilesKnown     bool
	Confirm                          bool
	before                           map[string]any
	Root, Shared, Users, DefaultUser string
	Now                              float64
	Warnings                         []string
	plan                             *j.Object
	write                            func(string, []byte, bool) (bool, error)
}

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }
func text(v any) string      { s, _ := v.(string); return s }
func number(v any) float64   { n, _ := v.(float64); return n }
func integer(v any) bool {
	n, ok := v.(float64)
	return ok && n >= 0 && n <= 9007199254740991 && math.Trunc(n) == n
}
func timestamp(v any) bool { n, ok := v.(float64); return ok && !math.IsNaN(n) && !math.IsInf(n, 0) }
func nullableTime(o *j.Object, k string) bool {
	return o.Has(k) && (o.Get(k) == nil || timestamp(o.Get(k)))
}

var token = func(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func pretty(v any, newline bool) []byte {
	var b bytes.Buffer
	if err := json.Indent(&b, j.Encode(v), "", "  "); err != nil {
		panic(err)
	}
	if newline {
		b.WriteByte('\n')
	}
	return b.Bytes()
}
func (s *store) path(name string) string { return filepath.Join(s.Shared, name+".json") }
func validate(name string, v any) error {
	o := object(v)
	if name == "auth" {
		if o == nil || !integer(o.Get("revision")) || !o.Has("secret") || !(o.Get("secret") == nil || len(j.CodeUnits(text(o.Get("secret")))) >= 32) || !nullableTime(o, "secretUpdatedAt") || (o.Get("secret") == nil && o.Get("secretUpdatedAt") != nil) || !nullableTime(o, "attemptsUpdatedAt") || object(o.Get("attempts")) == nil {
			return errors.New("Invalid authentication record")
		}
		for _, v := range object(o.Get("attempts")).Values() {
			a := object(v)
			if a == nil || !integer(a.Get("failures")) || !nullableTime(a, "lockedUntil") || !timestamp(a.Get("updatedAt")) {
				return errors.New("Invalid login-attempt record")
			}
		}
	} else if name == "paired-devices" {
		rows, ok := o.Get("devices").([]any)
		if o == nil || !integer(o.Get("revision")) || !integer(o.Get("nextId")) || number(o.Get("nextId")) < 1 || !ok {
			return errors.New("Invalid paired-device registry")
		}
		ids, keys, tokens := map[float64]bool{}, map[string]bool{}, map[string]bool{}
		for _, v := range rows {
			d := object(v)
			if d == nil {
				return errors.New("Invalid paired-device record")
			}
			id, key, t := number(d.Get("id")), text(d.Get("pubkey")), text(d.Get("token"))
			_, label := d.Get("label").(string)
			if !integer(d.Get("id")) || id < 1 || id >= number(o.Get("nextId")) || key == "" || t == "" || text(d.Get("user")) == "" || !label || !timestamp(d.Get("created_at")) || !nullableTime(d, "last_seen") || !(d.Get("revoked") == float64(0) || d.Get("revoked") == float64(1)) || ids[id] || keys[key] || tokens[t] {
				return errors.New("Invalid paired-device record")
			}
			ids[id] = true
			keys[key] = true
			tokens[t] = true
		}
	}
	return nil
}
func (s *store) persist(name string, v any, exclusive bool) error {
	if err := validate(name, v); err != nil {
		return err
	}
	data := pretty(v, true)
	published, err := s.write(s.path(name), data, exclusive)
	if err != nil {
		if !published {
			return fmt.Errorf("Unable to save security state: %s: %w", name, err)
		}
		s.Confirm = true
		s.Warnings = append(s.Warnings, fmt.Sprintf("Security state %s was applied; its final directory flush failed.", name))
	}
	return nil
}
func (s *store) guard(path string) error {
	exists, err := storage.Exists(path)
	if err != nil || exists {
		return err
	}
	published, err := s.write(path, []byte("initialized\n"), true)
	if os.IsExist(err) {
		return nil
	}
	if err != nil && published {
		s.Confirm = true
		s.Warnings = append(s.Warnings, "Security initialization was applied; its final directory flush failed.")
		return nil
	}
	return err
}
func (s *store) initialize() error {
	guard, err := storage.Exists(filepath.Join(s.Shared, "security.initialized"))
	if err != nil {
		return err
	}
	a, err := storage.Exists(s.path("auth"))
	if err != nil {
		return err
	}
	d, err := storage.Exists(s.path("paired-devices"))
	if err != nil {
		return err
	}
	if guard || a || d {
		s.SecurityKnown = true
		if !guard && a && d {
			return s.guard(filepath.Join(s.Shared, "security.initialized"))
		}
		return nil
	}
	if s.SecurityKnown {
		return errors.New("Security state unavailable: expected records and initialization guard are missing; restore the saved state before authenticating")
	}
	if err = s.persist("auth", j.New("revision", 0, "secret", token(32), "secretUpdatedAt", s.Now, "attemptsUpdatedAt", nil, "attempts", j.New()), true); err != nil {
		return err
	}
	s.SecurityKnown = true
	if err = s.persist("paired-devices", j.New("revision", 0, "nextId", 1, "devices", []any{}), true); err != nil {
		return err
	}
	return s.guard(filepath.Join(s.Shared, "security.initialized"))
}
func (s *store) load(name string) (*j.Object, error) {
	if err := s.initialize(); err != nil {
		return nil, err
	}
	data, err := storage.ReadRegularFile(s.path(name))
	var v any
	if err == nil {
		v, err = j.Decode(data)
	}
	if err == nil {
		err = validate(name, v)
	}
	if err != nil {
		return nil, fmt.Errorf("Security state unavailable: %s; restore the saved record before authenticating: %w", name, err)
	}
	if s.before == nil {
		s.before = map[string]any{}
	}
	s.before[name] = string(data)
	return object(v), nil
}

// Plans retain the exact outcome and random credentials before publication. A
// disconnected worker can publish the same plan without repeating domain effects.
func (s *store) stage(name string, v any) error {
	if name != "users" {
		if err := validate(name, v); err != nil {
			return err
		}
	}
	if name == "users" {
		if err := storage.MkdirAll(s.Shared, 0777); err != nil {
			return err
		}
	}
	before, ok := s.before[name]
	if !ok {
		return errors.New("Authentication mutation has no loaded record snapshot")
	}
	if s.plan != nil {
		return errors.New("Authentication operation attempted multiple record writes")
	}
	shared, err := filepath.Abs(s.Shared)
	if err != nil {
		return err
	}
	if err = s.snapshot(); err != nil {
		return err
	}
	s.plan = j.New("directory", directoryValue(s.Directory), "sharedRoot", shared, "record", name, "before", before, "after", string(pretty(v, name != "users")))
	return nil
}
func (s *store) publish(p *j.Object) (any, bool, error) {
	if p == nil {
		return nil, false, fmt.Errorf("%w: Authentication plan is required", errInvalidPlan)
	}
	shared, err := filepath.Abs(s.Shared)
	if err != nil {
		return nil, false, err
	}
	if p.Get("sharedRoot") != shared {
		return nil, false, fmt.Errorf("%w: Authentication plan belongs to another root", errInvalidPlan)
	}
	if err = s.checkDirectory(object(p.Get("directory"))); err != nil {
		return nil, false, err
	}
	name := text(p.Get("record"))
	if name != "auth" && name != "paired-devices" && name != "users" {
		return nil, false, fmt.Errorf("%w: Invalid authentication plan record", errInvalidPlan)
	}
	after, ok := p.Get("after").(string)
	if !ok {
		return nil, false, fmt.Errorf("%w: Invalid authentication plan", errInvalidPlan)
	}
	var data []byte
	if name == "users" {
		data, err = storage.ReadFile(s.path(name))
	} else {
		data, err = storage.ReadRegularFile(s.path(name))
	}
	if err != nil && !os.IsNotExist(err) {
		return nil, false, err
	}
	if err == nil && equivalent(string(data), after) {
		path := s.path(name)
		if name == "users" {
			path, err = storage.CanonicalWritePath(path)
			if err != nil {
				return nil, false, err
			}
		}
		if err = storage.ConfirmPublication(path); err != nil {
			return p.Get("result"), true, err
		}
		return p.Get("result"), false, nil
	}
	if os.IsNotExist(err) && p.Get("before") != nil {
		return nil, false, fmt.Errorf("Saved %s record is unavailable; pending update retained until restoration: %w", name, err)
	}
	if err == nil && !equivalent(text(p.Get("before")), string(data)) {
		return nil, false, errStateChanged
	}
	value, err := j.Decode([]byte(after))
	if err != nil {
		return nil, false, fmt.Errorf("%w: %v", errInvalidPlan, err)
	}
	if name != "users" {
		if err = validate(name, value); err != nil {
			return nil, false, fmt.Errorf("%w: %v", errInvalidPlan, err)
		}
	}
	var published bool
	if name == "users" {
		if err = s.profileGuard(); err != nil {
			return nil, false, err
		}
		mode := os.FileMode(0666)
		replace := storage.ReplaceFile
		if info, e := storage.Stat(s.path(name)); e == nil {
			mode = info.Mode().Perm()
			replace = storage.ReplaceFilePreservingMode
		} else if !os.IsNotExist(e) {
			return nil, false, e
		}
		path, e := storage.CanonicalWritePath(s.path(name))
		if e != nil {
			return nil, false, e
		}
		published, err = replace(path, []byte(after), mode)
	} else {
		published, err = s.write(s.path(name), []byte(after), false)
	}
	return p.Get("result"), published && err != nil, err
}

var errInvalidPlan = errors.New("Invalid authentication plan")
var errStateChanged = errors.New("Authentication state changed; pending update was preserved and cannot overwrite the current record")

func equivalent(a, b string) bool {
	if a == b {
		return true
	}
	x, e := j.Decode([]byte(a))
	if e != nil {
		return false
	}
	y, e := j.Decode([]byte(b))
	if e != nil {
		return false
	}
	left, e := j.Canonical(x)
	if e != nil {
		return false
	}
	right, e := j.Canonical(y)
	return e == nil && left == right
}
