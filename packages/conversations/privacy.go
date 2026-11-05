package conversations

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"math"
	"slices"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
	"golang.org/x/crypto/scrypt"
)

var privacySalt = func() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func privacyMeta(value any) *Object {
	if !isString(value) {
		return New()
	}
	parsed, err := Decode([]byte(str(value)))
	if err != nil || obj(parsed) == nil {
		return New()
	}
	return obj(parsed)
}
func privacyRow(row *Object) *Object {
	return row.Copy().Merge(New("meta", privacyMeta(row.Get("meta"))))
}
func privacyPrivate(metadata *Object) bool {
	return obj(obj(metadata.Get("meta")).Get("privacy")).Get("private") == true
}
func privacyMasked(metadata *Object) string {
	return autonomyHash(str(metadata.Get("id")) + ":" + str(metadata.Get("name")))
}

// Inspector and foreground access share this traversal. Their readers retain their own scope and caching.
func privacyLocked(metadata *Object, user string, unlocked []any, read func(string) (*Object, error)) (bool, error) {
	visited := map[string]bool{}
	for metadata != nil {
		id := str(metadata.Get("id"))
		if visited[id] {
			return true, nil
		}
		visited[id] = true
		meta := obj(metadata.Get("meta"))
		if privacyPrivate(metadata) && !slices.Contains(unlocked, any(id)) {
			return true, nil
		}
		if !worker(meta) {
			return false, nil
		}
		system := obj(meta.Get("system"))
		if system.Get("ownerUserId") != user {
			return true, nil
		}
		parent := str(system.Get("parentSessionId"))
		if parent == "" {
			return false, nil
		}
		next, err := read(parent)
		if err != nil {
			return true, err
		}
		if next == nil {
			return true, nil
		}
		metadata = next
	}
	return false, nil
}
func privacyKey(password, salt string) ([]byte, error) {
	return scrypt.Key([]byte(j.UTF8(password)), []byte(j.UTF8(salt)), 16384, 8, 1, 64)
}
func privacyPassword(password string, verifier *Object) bool {
	p := obj(verifier.Get("parameters"))
	if verifier.Get("algorithm") != "scrypt" || verifier.Get("version") != float64(1) || !truth(verifier.Get("salt")) || !truth(verifier.Get("hash")) || p.Get("N") != float64(16384) || p.Get("r") != float64(8) || p.Get("p") != float64(1) || p.Get("keyLength") != float64(64) {
		return false
	}
	if !isString(verifier.Get("salt")) || !isString(verifier.Get("hash")) {
		return false
	}
	// Buffer accepts both alphabets, padding and non-alphabet bytes.
	var clean strings.Builder
	for _, c := range strings.NewReplacer("-", "+", "_", "/").Replace(str(verifier.Get("hash"))) {
		if c == '=' {
			break
		}
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' {
			clean.WriteRune(c)
		}
	}
	expected, _ := base64.RawStdEncoding.DecodeString(clean.String())
	if len(expected) != 64 {
		return false
	}
	actual, err := privacyKey(password, str(verifier.Get("salt")))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(expected, actual) == 1
}

// Foreground session reads retain readable headers when only message history is damaged.
// Inspector reads deliberately remain strict through their existing reader.
func (a *autonomyRequest) privacyRead(directory, id string) (*Object, error, error) {
	row, failure := a.stateRead(directory, id)
	if failure == nil {
		return row, nil, nil
	}
	var history *chatReadError
	if !errors.As(failure, &history) {
		return nil, nil, failure
	}
	if err := a.chatDirectories(directory); err != nil {
		return nil, nil, err
	}
	value, err := runStore(New("op", "read-metadata", "directory", directory, "id", id))
	if err != nil {
		return nil, nil, stateStorage(err)
	}
	metadata := obj(value)
	if metadata.Get("id") != id || truth(obj(metadata.Get("meta")).Get("deleted")) {
		return nil, nil, failure
	}
	return New("chat", New("metadata", metadata)), failure, nil
}
func (a *autonomyRequest) privacyLocked(metadata *Object, user, directory string, unlocked []any) (bool, error) {
	return privacyLocked(metadata, user, unlocked, func(id string) (*Object, error) {
		row, _, err := a.privacyRead(directory, id)
		return obj(obj(row.Get("chat")).Get("metadata")), err
	})
}
func (a *autonomyRequest) privacy() (any, error) {
	q := a.q
	command := str(q.Get("command"))
	row := privacyRow(obj(q.Get("row")))
	unlocked, user := arr(q.Get("unlocked")), str(q.Get("userId"))
	switch command {
	case "isPrivate":
		return privacyPrivate(row), nil
	case "mask":
		return privacyMasked(row), nil
	case "summary":
		private := privacyPrivate(row)
		locked := private && !slices.Contains(unlocked, row.Get("id"))
		name := row.Get("name")
		if locked {
			name = privacyMasked(row)
		}
		return New("private", private, "locked", locked, "name", name), nil
	case "locked":
		return a.privacyLocked(row, user, str(q.Get("directory")), unlocked)
	case "prepare":
		return a.privacyPrepare()
	}
	return nil, errors.New("Unknown conversation privacy operation")
}
func (a *autonomyRequest) privacyPrepare() (any, error) {
	q := a.q
	command, id := str(q.Get("change")), str(q.Get("sessionId"))
	result := New("value", nil)
	switch command {
	case "private", "public":
		result.Set("value", false)
	case "unlock":
		result.Set("value", "not_found")
	case "lock":
	default:
		return nil, errors.New("Unknown privacy change")
	}
	if id == "system_notifications" && command != "lock" {
		return New("result", result), nil
	}
	if command == "private" && !truth(q.Get("password")) {
		return nil, errors.New("Password is required")
	}
	granted := slices.Contains(arr(q.Get("unlocked")), any(id))
	if command == "lock" && (!granted || q.Get("signalChange") == false) {
		return New("result", result), nil
	}
	directory := str(q.Get("directory"))
	row, damaged, err := a.privacyRead(directory, id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return New("result", result), nil
	}
	metadata := obj(obj(row.Get("chat")).Get("metadata"))
	meta := obj(metadata.Get("meta"))
	after, hasAfter := meta.Get("privacy"), meta.Has("privacy")
	switch command {
	case "private", "public":
		locked, err := a.privacyLocked(metadata, str(q.Get("userId")), directory, arr(q.Get("unlocked")))
		if err != nil {
			return nil, err
		}
		if locked {
			return nil, errors.New("Session is locked")
		}
		if damaged != nil {
			return nil, damaged
		}
		if command == "private" {
			salt := privacySalt()
			key, err := privacyKey(str(q.Get("password")), salt)
			if err != nil {
				return nil, err
			}
			after = New("private", true, "password", New("algorithm", "scrypt", "version", 1, "salt", salt, "hash", base64.RawURLEncoding.EncodeToString(key), "parameters", New("N", 16384, "r", 8, "p", 1, "keyLength", 64)))
			hasAfter = true
		} else {
			after = nil
			hasAfter = false
		}
		result.Set("value", true)
		result.Set("grant", false)
	case "unlock":
		privacy := obj(meta.Get("privacy"))
		result.Set("value", "ok")
		if !truth(privacy.Get("private")) {
			return New("result", result), nil
		}
		if privacy.Get("password") == nil {
			kind := "undefined"
			if privacy.Has("password") {
				kind = "null"
			}
			return nil, errors.New("Cannot read properties of " + kind + " (reading 'algorithm')")
		}
		if !privacyPassword(str(q.Get("password")), obj(privacy.Get("password"))) {
			result.Set("value", "invalid")
			return New("result", result), nil
		}
		result.Set("grant", true)
		if granted {
			return New("result", result), nil
		}
	}
	if damaged != nil {
		return nil, damaged
	}
	at := j.Number(q.Get("now"))
	if !followUpFinite(at) {
		return nil, errors.New("Invalid conversation time")
	}
	if command == "unlock" || command == "lock" {
		at = math.Max(num(at), num(metadata.Get("updated_at"))+1)
	}
	plan := New("directory", directory, "sessionId", id, "observed", row.Get("fingerprint"), "beforeHash", autonomyHash(string(Encode(row.Get("chat")))), "change", command, "after", after, "hasAfter", hasAfter, "at", at, "result", result)
	return New("plan", plan, "result", result), nil
}
func (a *autonomyRequest) privacyApply(directory string, row, chat *Object) (any, error) {
	plan := obj(a.q.Get("plan"))
	metadata := obj(chat.Get("metadata"))
	meta := obj(metadata.Get("meta"))
	if plan == nil || plan.Get("directory") != directory || plan.Get("sessionId") != metadata.Get("id") {
		return nil, errors.New("Privacy change belongs to another conversation")
	}
	if plan.Get("observed") != row.Get("fingerprint") && plan.Get("beforeHash") != autonomyHash(string(Encode(row.Get("chat")))) {
		if truth(a.q.Get("recovering")) && meta.Has("privacy") == truth(plan.Get("hasAfter")) && j.DeepEqual(meta.Get("privacy"), plan.Get("after")) && num(metadata.Get("updated_at")) >= math.Floor(num(plan.Get("at"))/1000)*1000 {
			return mutationResult(plan.Get("result"), []any{metadata.Get("id")}), a.stateConfirm(directory, row)
		}
		return nil, errConversationChanged
	}
	if truth(plan.Get("hasAfter")) {
		meta.Set("privacy", plan.Get("after"))
	} else {
		meta.Del("privacy")
	}
	metadata.Set("updated_at", plan.Get("at"))
	return mutationResult(plan.Get("result"), []any{metadata.Get("id")}), a.mutationSave(directory, row, chat)
}
