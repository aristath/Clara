package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/text/cases"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
	"path/filepath"
	"strconv"
)

var userCharacters = regexp.MustCompile(`[^a-z0-9_-]+`)
var pinPattern = regexp.MustCompile(`^[0-9]{4}$`)

func cleanUser(v string) string {
	return strings.Trim(userCharacters.ReplaceAllString(cases.Lower(language.Und).String(j.Trim(v)), "-"), "-")
}
func requireUser(v any) (string, error) {
	id := cleanUser(text(v))
	if id == "" {
		return "", errors.New("userId is required")
	}
	return id, nil
}
func label(id string) string {
	parts := strings.FieldsFunc(id, func(r rune) bool { return r == '-' || r == '_' })
	for i, p := range parts {
		parts[i] = strings.ToUpper(p[:1]) + p[1:]
	}
	if len(parts) == 0 {
		return "User"
	}
	return strings.Join(parts, " ")
}
func pin(value any) (string, error) {
	p, ok := value.(string)
	if !ok || !pinPattern.MatchString(p) {
		return "", errors.New("PIN must be 4 digits")
	}
	return p, nil
}
func hashPin(pin, salt string) string {
	sum := sha256.Sum256([]byte(j.UTF8(salt + ":" + pin)))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}
func details(profile *j.Object) any {
	if profile == nil {
		return nil
	}
	return j.New("id", profile.Get("id"), "label", profile.Get("label"), "pinConfigured", text(profile.Get("pinHash")) != "" && text(profile.Get("pinSalt")) != "")
}
func (s *store) profiles() ([]any, error) {
	configured := []any{}
	if s.before == nil {
		s.before = map[string]any{}
	}
	data, err := storage.ReadFile(s.path("users"))
	if err == nil {
		s.before["users"] = string(data)
		s.ProfilesKnown = true
		raw, e := j.Decode(data)
		if e != nil {
			return nil, e
		}
		o := object(raw)
		if raw == nil {
			return nil, errors.New("users.json must be an object")
		}
		if o == nil {
			o = j.New()
		}
		if o.Has("users") {
			rows, ok := o.Get("users").([]any)
			if !ok {
				return nil, errors.New("users.json users must be an array")
			}
			for i, v := range rows {
				entry := object(v)
				field := fmt.Sprintf("users.json users[%d]", i)
				if entry == nil {
					return nil, fmt.Errorf("%s must be an object", field)
				}
				id, ok := entry.Get("id").(string)
				if !ok {
					return nil, fmt.Errorf("%s.id must be a string", field)
				}
				id = cleanUser(id)
				if id == "" {
					return nil, fmt.Errorf("%s.id is required", field)
				}
				name := label(id)
				if entry.Has("label") {
					value, ok := entry.Get("label").(string)
					if !ok {
						return nil, fmt.Errorf("%s.label must be a string", field)
					}
					if j.Trim(value) != "" {
						name = j.Trim(value)
					}
				}
				p := j.New("id", id, "label", name)
				for _, k := range []string{"pinHash", "pinSalt"} {
					if entry.Has(k) {
						v, ok := entry.Get(k).(string)
						if !ok {
							return nil, fmt.Errorf("%s.%s must be a string", field, k)
						}
						if v != "" {
							p.Set(k, v)
						}
					}
				}
				configured = append(configured, p)
			}
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	} else {
		exists, e := storage.Exists(filepath.Join(s.Shared, "users.initialized"))
		if e != nil {
			return nil, e
		}
		if exists || s.ProfilesKnown {
			s.ProfilesKnown = true
			return nil, errors.New("Profile state unavailable: users.json is missing; restore the saved profiles before authenticating")
		}
		s.before["users"] = nil
	}
	if err == nil {
		if err = s.profileGuard(); err != nil {
			return nil, err
		}
	}
	byID := map[string]*j.Object{}
	order := []string{}
	add := func(p *j.Object) {
		id := text(p.Get("id"))
		if id == "clara" {
			return
		}
		if _, ok := byID[id]; !ok {
			order = append(order, id)
		}
		byID[id] = p
	}
	add(j.New("id", s.DefaultUser, "label", label(s.DefaultUser)))
	entries, e := storage.ReadDir(s.Users)
	if e != nil && !os.IsNotExist(e) {
		return nil, e
	}
	for _, entry := range entries {
		if entry.IsDir() {
			id := cleanUser(entry.Name())
			if id == "" {
				id = "user"
			}
			add(j.New("id", id, "label", label(id)))
		}
	}
	for _, v := range configured {
		add(object(v))
	}
	result := make([]any, 0, len(order))
	for _, id := range order {
		result = append(result, byID[id])
	}
	c := collate.New(language.AmericanEnglish)
	sort.SliceStable(result, func(i, k int) bool {
		return c.CompareString(text(object(result[i]).Get("label")), text(object(result[k]).Get("label"))) < 0
	})
	return result, nil
}
func (s *store) profile(user string) (*j.Object, error) {
	profiles, err := s.profiles()
	if err != nil {
		return nil, err
	}
	for _, v := range profiles {
		p := object(v)
		if p.Get("id") == user {
			return p, nil
		}
	}
	return nil, nil
}
func (s *store) login(q *j.Object) (any, error) {
	user, err := requireUser(q.Get("user"))
	if err != nil {
		return nil, err
	}
	p, err := pin(q.Get("pin"))
	if err != nil {
		return nil, err
	}
	profile, err := s.profile(user)
	if err != nil {
		return nil, err
	}
	record, err := s.load("auth")
	if err != nil {
		return nil, err
	}
	attempts := object(record.Get("attempts"))
	a := object(attempts.Get(user))
	locked := number(a.Get("lockedUntil"))
	now := s.Now
	if q.Has("loginNow") {
		now = number(q.Get("loginNow"))
		if raw, ok := q.Get("loginNow").(string); ok {
			if n, e := strconv.ParseFloat(raw, 64); e == nil {
				now = n
			}
		}
	}
	if profile != nil && locked != 0 && locked > now {
		return j.New("ok", false, "status", "locked", "remainingAttempts", 0, "lockedUntil", locked), nil
	}
	valid := profile != nil
	if valid {
		h, salt := text(profile.Get("pinHash")), text(profile.Get("pinSalt"))
		if h == "" || salt == "" {
			valid = p == "0000"
		} else {
			valid = h == hashPin(p, salt)
		}
	}
	var result any
	if valid {
		attempts.Del(user)
		result = j.New("ok", true, "userId", user)
	} else {
		failures := number(a.Get("failures")) + 1
		if locked != 0 && locked <= now {
			failures = 1
		}
		var until any
		status := "invalid"
		if failures >= 3 {
			until = now + 10800000
			status = "locked"
		}
		attempts.Set(user, j.New("failures", failures, "lockedUntil", until, "updatedAt", now))
		result = j.New("ok", false, "status", status, "remainingAttempts", mathMax(0, 3-failures), "lockedUntil", until)
	}
	record.Set("attemptsUpdatedAt", s.Now)
	record.Set("revision", number(record.Get("revision"))+1)
	return result, s.stage("auth", record)
}
func mathMax(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}
func (s *store) updateProfile(q *j.Object) (any, error) {
	user, err := requireUser(q.Get("user"))
	if err != nil {
		return nil, err
	}
	profiles, err := s.profiles()
	if err != nil {
		return nil, err
	}
	var current *j.Object
	for _, v := range profiles {
		if object(v).Get("id") == user {
			current = object(v)
			break
		}
	}
	if current == nil {
		return nil, errors.New("Unknown user")
	}
	input := object(q.Get("input"))
	if input == nil {
		input = j.New()
	}
	if input.Has("label") {
		name, ok := input.Get("label").(string)
		if !ok {
			return nil, errors.New("Name must be a string")
		}
		name = j.Trim(name)
		if name == "" {
			return nil, errors.New("Name is required")
		}
		current.Set("label", name)
	}
	if input.Has("pin") && input.Get("pin") != "" {
		p, e := pin(input.Get("pin"))
		if e != nil {
			return nil, e
		}
		salt := token(16)
		current.Set("pinHash", hashPin(p, salt))
		current.Set("pinSalt", salt)
	}
	return details(current), s.stage("users", j.New("users", profiles))
}

// Remember that configured PINs existed, so losing users.json cannot enable
// directory discovery's default PIN. Existing installations enroll on first read.
func (s *store) profileGuard() error {
	exists, e := storage.Exists(filepath.Join(s.Shared, "users.initialized"))
	if e != nil || exists {
		if exists {
			s.ProfilesKnown = true
		}
		return e
	}
	if err := storage.MkdirAll(s.Shared, 0777); err != nil {
		return err
	}
	path, err := storage.CanonicalWritePath(filepath.Join(s.Shared, "users.initialized"))
	if err != nil {
		return err
	}
	err = s.guard(path)
	if err == nil {
		s.ProfilesKnown = true
	}
	return err
}
