package conversations

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Core retains these native observations through replacement of the Go
// application owner. No additional records or execution ledger are created.
type autonomyRequest struct {
	q, guard       *Object
	changed, retry bool
}

var autonomyMutex sync.Mutex

func autonomy(r *Object) any {
	autonomyMutex.Lock()
	defer autonomyMutex.Unlock()
	if numbers, ok := r.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(r, numbers); err != nil {
			return New("error", err.Error())
		}
	}
	guard := obj(clone(r.Get("guard")))
	if guard == nil {
		guard = New("directories", New(), "files", New())
	}
	guard.Ensure("directories")
	guard.Ensure("files")
	a := &autonomyRequest{q: r, guard: guard}
	value, err := a.run()
	reply := New("value", value, "guard", guard, "changed", a.changed, "retry", a.retry)
	if err != nil {
		reply.Set("error", err.Error())
		var admission *RunAdmissionError
		if errors.As(err, &admission) {
			reply.Set("code", "chat_run_busy")
			reply.Set("status", 409)
		}
		var request *ChatRequestError
		if errors.As(err, &request) {
			reply.Set("status", request.Status)
		}
		var stateError *stateStorageError
		if errors.As(err, &stateError) {
			reply.Set("storage", true)
		}
		var conflict *mutationConflict
		if errors.As(err, &conflict) {
			reply.Set("conflict", true)
		}
		var history *chatReadError
		if errors.As(err, &history) {
			reply.Set("historyError", history.id)
		}
		var argument *toolArgumentError
		if errors.As(err, &argument) {
			reply.Set("toolError", New("key", argument.key, "field", argument.field))
		}
		var errno syscall.Errno
		if errors.As(err, &errno) {
			reply.Set("errno", -int(errno))
		}
	}
	safe, numbers := j.EncodeSpecialNumbers(reply)
	obj(safe).Set("numbers", numbers)
	return safe
}

func autonomyHash(text string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(j.UTF8(text)))) }

func (a *autonomyRequest) directory(path string) error {
	var err error
	path, err = filepath.Abs(path)
	if err != nil {
		return err
	}
	if err := storage.RealDirectory(path); err != nil {
		return err
	}
	directories := obj(a.guard.Get("directories"))
	if id := str(directories.Get(path)); id != "" {
		return (&storage.DirectoryIdentity{Path: path, ID: id}).Check()
	}
	identity, err := storage.SnapshotDirectory(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err == nil {
		directories.Set(path, identity.ID)
	}
	return err
}

func (a *autonomyRequest) run() (any, error) {
	if a.q.Get("requireUnlocked") == true {
		row, _, err := a.privacyRead(str(a.q.Get("directory")), str(a.q.Get("sessionId")))
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, errors.New("Session not found")
		}
		metadata := obj(obj(row.Get("chat")).Get("metadata"))
		locked, err := a.privacyLocked(metadata, str(a.q.Get("userId")), str(a.q.Get("directory")), arr(a.q.Get("unlocked")))
		if err != nil {
			return nil, err
		}
		if locked {
			return nil, errors.New("Session is locked")
		}
	}

	switch a.q.Get("action") {
	case "tool-messages":
		return a.conversationTool()
	case "working-memory":
		return a.workingMemory()
	case "tool-policy":
		return a.toolPolicy()
	case "privacy":
		return a.privacy()
	case "inspect":
		return a.inspect()
	case "notification":
		return a.notification()
	case "queue":
		return a.queue()
	case "follow-up":
		return a.followUp()
	case "scope":
		_, _, err := a.sessionID()
		return nil, err
	case "busy":
		return autonomyBusy(str(a.q.Get("kind")), obj(a.q.Get("state"))), nil
	case "rest-tool":
		return a.restTool()
	case "observe":
		return a.observe()
	case "plan":
		return a.plan()
	case "settle":
		return a.settle()
	case "session":
		return a.session()
	case "chatRun":
		return a.chatRun()
	case "application":
		return a.application()
	case "read-state":
		return a.readState()
	case "prepare-mutation":
		return a.prepareMutation()
	case "mutation":
		return a.mutation()
	case "toolResults":
		return a.toolResults(nil)
	case "thought":
		return a.thought()
	case "rest":
		return autonomyRest(a.q.Get("value")), nil
	case "topic":
		return a.topic()
	case "schedule":
		return a.schedule()
	case "metadata":
		kind, user, topic := str(a.q.Get("kind")), str(a.q.Get("userId")), a.q.Get("topic")
		if a.q.Has("topic") && (kind != "generic" || !autonomyTopic(topic)) {
			return nil, errors.New("Subconscious topics belong to generic autonomy and use Markdown filenames")
		}
		return autonomyMetadata(kind, user, topic), nil
	case "parse-metadata":
		return parseAutonomyMetadata(a.q.Get("value")), nil
	}
	return nil, errors.New("Unknown autonomy operation")
}
