package conversations

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	storage "github.com/aristath/go-storage"
)

func autonomyMetadata(kind, user string, topic any) *Object {
	system := New("kind", "autonomy", "autonomyKind", kind, "ownerUserId", user)
	if topic != nil {
		system.Set("topic", topic)
	}
	return New("system", system)
}

func parseAutonomyMetadata(value any) *Object {
	if !isString(value) || str(value) == "" {
		return nil
	}
	decoded, err := Decode([]byte(str(value)))
	if err != nil {
		return nil
	}
	metadata := obj(decoded)
	system := obj(metadata.Get("system"))
	if system.Get("kind") != "autonomy" || (system.Get("autonomyKind") != "generic" && system.Get("autonomyKind") != "user") || !isString(system.Get("ownerUserId")) {
		return nil
	}
	if system.Has("topic") && (system.Get("autonomyKind") != "generic" || !autonomyTopic(system.Get("topic"))) {
		return nil
	}
	return metadata
}

func (a *autonomyRequest) sessionID() (string, string, error) {
	kind, user := str(a.q.Get("kind")), str(a.q.Get("userId"))
	if kind != "generic" && kind != "user" {
		return "", "", errors.New("Invalid autonomy scope")
	}
	if a.q.Has("topic") {
		if kind != "generic" {
			return "", "", errors.New("Only generic autonomy has subconscious topics")
		}
		key, err := autonomyTopicKey(a.q.Get("topic"))
		return "system_autonomy_topic_" + key, "clara", err
	}
	if kind == "generic" {
		return "system_autonomy_generic", "clara", nil
	}
	return "system_autonomy_user_" + user, user, nil
}

func (a *autonomyRequest) currentSession() (string, error) {
	base, owner, err := a.sessionID()
	if err != nil {
		return "", err
	}
	root, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return "", err
	}
	for _, dir := range []string{root, filepath.Join(root, "archived"), filepath.Join(root, "workers")} {
		if err = a.directory(dir); err != nil {
			return "", err
		}
	}
	files, err := Files(root)
	if err != nil {
		return "", err
	}
	active := []string{}
	present := map[string]bool{}
	key := root + "\x00" + base
	known := str(a.guard.Ensure("sessions").Get(key))
	for _, value := range files {
		file := obj(value)
		id := str(file.Get("id"))
		present[id] = true
		text, err := readText(str(file.Get("path")))
		var metadata *Object
		if err == nil {
			metadata, err = ParseMetadata(text)
		}
		if err != nil {
			if id == known || id == base || strings.HasPrefix(id, base+"_") {
				return "", err
			}
			continue
		}
		system := obj(parseAutonomyMetadata(string(Encode(metadata.Get("meta")))).Get("system"))
		matches := system != nil && system.Get("autonomyKind") == a.q.Get("kind") && system.Get("ownerUserId") == owner && strictEqual(system.Get("topic"), a.q.Get("topic"))
		if metadata.Get("id") != id {
			if matches || id == known || id == base || strings.HasPrefix(id, base+"_") {
				return "", errors.New("Conversation ID does not match its filename")
			}
			continue
		}
		if truth(obj(metadata.Get("meta")).Get("deleted")) {
			if matches || id == known {
				return "", errors.New("Autonomy conversation was deleted; restore it before starting another cycle")
			}
			continue
		}
		if matches && (a.q.Get("command") == "ensure" || truth(a.q.Get("recovering"))) {
			if err := storage.ConfirmPublication(str(file.Get("path"))); err != nil {
				return "", err
			}
			if metadata.Get("archived_at") != nil {
				if err := Place(root, metadata); err != nil {
					return "", err
				}
			}
		}
		if metadata.Get("archived_at") == nil && matches {
			active = append(active, id)
		}
	}
	if known != "" && !present[known] {
		return "", errors.New("Autonomy conversation is unavailable; restore it before starting another cycle")
	}
	if len(active) > 1 {
		return "", errors.New("More than one active autonomy conversation exists for this scope")
	}
	if len(active) == 1 {
		a.guard.Ensure("sessions").Set(key, active[0])
		return active[0], nil
	}
	a.guard.Ensure("sessions").Set(key, "")
	return base, nil
}

func (a *autonomyRequest) session() (any, error) {
	if a.q.Get("command") == "prepare" {
		if _, _, err := a.sessionID(); err != nil {
			return nil, err
		}
		root, err := filepath.Abs(str(a.q.Get("directory")))
		if err != nil {
			return nil, err
		}
		if err := a.directory(root); err != nil {
			return nil, err
		}
		if err := storage.MkdirAllDurable(root, 0700, (*os.File).Sync); err != nil {
			return nil, err
		}
		return nil, a.directory(root)
	}
	if a.q.Get("command") == "id" {
		id, _, err := a.sessionID()
		return id, err
	}
	id, err := a.currentSession()
	if err != nil {
		return nil, err
	}
	if a.q.Get("command") == "current" {
		return id, nil
	}
	if a.q.Get("command") != "ensure" {
		return nil, errors.New("Unknown autonomy session operation")
	}
	root, err := filepath.Abs(str(a.q.Get("directory")))
	if err != nil {
		return nil, err
	}
	base, owner, _ := a.sessionID()
	row, err := Read(root, id)
	if err != nil {
		return nil, err
	}
	now := num(a.q.Get("now"))
	if row != nil {
		chat := obj(clone(row.Get("chat")))
		metadata := obj(chat.Get("metadata"))
		system := obj(parseAutonomyMetadata(string(Encode(metadata.Get("meta")))).Get("system"))
		if system.Get("autonomyKind") != a.q.Get("kind") || system.Get("ownerUserId") != owner || !strictEqual(system.Get("topic"), a.q.Get("topic")) {
			return nil, fmt.Errorf("Reserved autonomy session id '%s' is already in use with incompatible metadata", id)
		}
		archiveDue := false
		if a.q.Has("topic") {
			archiveDue = now-num(metadata.Get("created_at")) >= num(a.q.Get("topicArchiveDays"))*24*60*60*1000
		} else if a.q.Get("kind") == "generic" && a.q.Get("lastCompletedAt") != nil {
			completed := num(a.q.Get("lastCompletedAt"))
			archiveDue = num(metadata.Get("created_at")) <= completed && now-completed > 5*60*60*1000
		}
		if metadata.Get("archived_at") == nil && !archiveDue {
			return id, nil
		}
		if metadata.Get("archived_at") == nil {
			metadata.Set("archived_at", now)
			metadata.Set("updated_at", now)
			obj(metadata.Get("meta")).Del("related_memories")
			a.retry, a.changed = true, true
			if _, err = Write(root, chat, false, "", str(row.Get("fingerprint"))); err != nil {
				return nil, err
			}
		}
	} else if id != base {
		return nil, errors.New("Autonomy conversation disappeared; retry after restoring it")
	}
	previous, err := Read(root, base)
	if err != nil {
		return nil, err
	}
	next := base
	if previous != nil {
		uuid, err := jobUUID()
		if err != nil {
			return nil, err
		}
		next += "_" + uuid
	}
	name := "User autonomy"
	if a.q.Get("kind") == "generic" {
		name = "Generic autonomy"
	}
	if a.q.Has("topic") {
		name = str(a.q.Get("topic"))
	}
	metadata := New("format", float64(2), "id", next, "name", name, "name_source", "manual", "created_at", now, "updated_at", now, "agent_id", nil, "archived_at", nil, "meta", autonomyMetadata(str(a.q.Get("kind")), owner, a.q.Get("topic")))
	a.retry, a.changed = true, true
	if _, err = Write(root, New("metadata", metadata, "messages", []any{}), true, "", ""); err != nil {
		return nil, err
	}
	if err = a.directory(root); err != nil {
		return nil, err
	}
	a.guard.Ensure("sessions").Set(root+"\x00"+base, next)
	return next, nil
}

// Check the canonical queue before opening or restoring the action ledger.
func autonomyChatIdle(directory string, q *Object) (bool, error) {
	if q.Get("runStatus") == "running" {
		return false, nil
	}
	row, err := Read(directory, str(q.Get("sessionId")))
	if err != nil {
		return false, err
	}
	if row == nil {
		return false, errors.New("Autonomy conversation is unavailable; completion will retry")
	}
	pending, err := pendingChatInput(obj(row.Get("chat")), math.Inf(-1))
	return !pending, err
}
func (s *jobStore) autonomyCompleted(q *Object) (any, error) {
	_, pending, err := s.sessionWork(str(q.Get("sessionId")), num(q.Get("startedAt")))
	if err != nil || pending {
		return nil, err
	}
	return s.files.now, nil
}

func (a *autonomyRequest) restTool() (any, error) {
	if a.q.Get("command") == "available" {
		return restToolAvailable(a.q.Get("metadata"), a.q.Get("archivedAt"), a.q.Get("userId")), nil
	}
	denied := errors.New("Rest changes only the current autonomous session. Foreground chats and worker sessions cannot change its cadence.")
	if str(a.q.Get("sessionId")) == "" {
		return nil, denied
	}
	row, err := Read(str(a.q.Get("directory")), str(a.q.Get("sessionId")))
	if err != nil {
		return nil, stateStorage(err)
	}
	if row == nil {
		// A current session observed by the same owner cannot become a fresh
		// foreground denial merely because its record is temporarily unavailable.
		directory, e := filepath.Abs(str(a.q.Get("directory")))
		if e != nil {
			return nil, stateStorage(e)
		}
		for _, key := range a.guard.Ensure("sessions").Keys() {
			if strings.HasPrefix(key, directory+"\x00") && a.guard.Ensure("sessions").Get(key) == a.q.Get("sessionId") {
				return nil, stateStorage(errors.New("Autonomy conversation is unavailable; restore it before changing its cadence"))
			}
		}
	}
	metadata := obj(obj(row.Get("chat")).Get("metadata"))
	system := obj(parseAutonomyMetadata(string(Encode(metadata.Get("meta")))).Get("system"))
	if system == nil || system.Get("ownerUserId") != a.q.Get("userId") {
		return nil, denied
	}
	previous := a.q
	a.q = a.q.Copy()
	a.q.Set("kind", system.Get("autonomyKind"))
	if system.Has("topic") {
		a.q.Set("topic", system.Get("topic"))
	}
	defer func() { a.q = previous }()
	current, err := a.currentSession()
	if err != nil {
		return nil, stateStorage(err)
	}
	if current != str(a.q.Get("sessionId")) {
		return nil, denied
	}
	if a.q.Get("runStatus") != "running" || !truth(a.q.Get("invocationId")) {
		return nil, errors.New("Rest requires an active autonomous cycle and its runtime invocation identity")
	}
	scope := New("kind", system.Get("autonomyKind"), "userId", a.q.Get("userId"))
	if system.Has("topic") {
		scope.Set("topic", system.Get("topic"))
	}
	entry := New("scope", scope, "directory", a.q.Get("userDirectory"))
	value, err := a.scheduleFor(entry, "read", nil)
	if err != nil {
		return nil, err
	}
	cycle := obj(obj(value).Get("cycle"))
	if cycle == nil || num(a.q.Get("runCreatedAt")) < num(cycle.Get("startedAt")) {
		return nil, errors.New("No current scheduled autonomy cycle")
	}
	return a.scheduleFor(entry, "request", New("runId", cycle.Get("runId"), "id", a.q.Get("invocationId"), "minutes", a.q.Get("minutes")))
}

func autonomyBusy(kind string, state *Object) bool {
	if kind != "generic" {
		return truth(state.Get("busy"))
	}
	if num(obj(state.Get("recentChat")).Get("remainingMs")) > 0 {
		return true
	}
	for _, value := range arr(state.Get("active")) {
		if obj(value).Get("kind") == "chat" {
			return true
		}
	}
	return false
}

func restToolAvailable(metadata, archivedAt, user any) bool {
	system := obj(parseAutonomyMetadata(metadata).Get("system"))
	return system != nil && system.Get("ownerUserId") == user && archivedAt == nil
}
