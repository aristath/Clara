package instructions

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
)

type storageRoot struct {
	storage.DirectoryIdentity
	Root string `json:"root"`
}
type Request struct {
	Op          string         `json:"op"`
	CoreRoot    string         `json:"coreRoot"`
	OverlayRoot string         `json:"overlayRoot"`
	ID          string         `json:"id"`
	Existing    []string       `json:"existing"`
	Input       map[string]any `json:"input"`
	Skills      *bool          `json:"skills"`
	Now         *int64         `json:"now"`
	Storage     []storageRoot  `json:"storage"`
}
type Reply struct {
	Result     any    `json:"result"`
	Error      string `json:"error,omitempty"`
	Errno      *int   `json:"errno,omitempty"`
	Retryable  bool   `json:"retryable,omitempty"`
	Published  bool   `json:"published,omitempty"`
	InputError bool   `json:"inputError,omitempty"`
}

var stores = struct {
	sync.Mutex
	roots map[string]*Store
}{roots: map[string]*Store{}}

func store(core, overlay string) *Store {
	stores.Lock()
	defer stores.Unlock()
	key := core + "\x00" + overlay
	if stores.roots[key] == nil {
		stores.roots[key] = New(core, overlay)
	}
	return stores.roots[key]
}
func Run(q Request) Reply {
	var value any
	var err error
	var published bool
	mutation := q.Op == "save-skill" || q.Op == "delete-skill" || q.Op == "reset-skill"
	switch q.Op {
	case "sanitize-id":
		value, err = SanitizeID(q.ID)
	case "unique-id":
		value, err = UniqueID(q.ID, q.Existing)
	default:
		if q.CoreRoot == "" || q.OverlayRoot == "" {
			return Reply{Error: "Instructions roots are required"}
		}
		s := store(q.CoreRoot, q.OverlayRoot)
		s.mu.Lock()
		defer s.mu.Unlock()
		if mutation {
			if len(q.Storage) != 2 {
				return Reply{Error: "Original instructions storage identities are required"}
			}
			for i, identity := range q.Storage {
				if err := identity.Check(); err != nil {
					return Reply{Error: err.Error(), Retryable: true}
				}
				root, err := storage.CanonicalWritePath([]string{q.CoreRoot, q.OverlayRoot}[i])
				if err != nil {
					return Reply{Error: err.Error(), Retryable: true}
				}
				if root != identity.Root {
					return Reply{Error: "Instructions storage path changed: restore its original target", Retryable: true}
				}
			}
		}
		now := time.Now().UnixMilli()
		if q.Now != nil {
			now = *q.Now
		}
		switch q.Op {
		case "prepare-write":
			value, err = s.writeStorage()
		case "list-agents":
			value, err = s.ListAgents(now)
		case "resolve-agent":
			value, err = s.ResolveAgent(q.ID, q.Skills == nil || *q.Skills)
		case "load-skill":
			value, err = s.LoadSkill(q.ID)
		case "list-skills":
			value, err = s.ListSkills(false, now)
		case "skill-records":
			value, err = s.ListSkills(true, now)
		case "save-skill":
			value, published, err = s.SaveSkill(q.ID, q.Input)
		case "delete-skill":
			value, published, err = s.DeleteSkill(q.ID, false)
		case "reset-skill":
			value, published, err = s.DeleteSkill(q.ID, true)
		default:
			err = fmt.Errorf("Unknown instructions operation %s", q.Op)
		}
	}
	reply := Reply{Result: value, Published: published}
	if err != nil {
		reply.Error = err.Error()
		var errno syscall.Errno
		if errors.As(err, &errno) {
			n := -int(errno)
			reply.Errno = &n
		}
		var path *os.PathError
		var link *os.LinkError
		reply.InputError = mutation && !published && (errors.Is(err, syscall.ENAMETOOLONG) || errors.Is(err, syscall.EINVAL))
		reply.Retryable = published || (mutation || q.Op == "prepare-write") && !reply.InputError && (errors.As(err, &path) || errors.As(err, &link) || errors.As(err, &errno))
	}
	return reply
}

// Retained edits must not be replayed into a replacement or unmounted store.
// A missing overlay is valid on first use; bind it to its existing ancestor.
func (s *Store) writeStorage() ([]storageRoot, error) {
	identities := []storageRoot{}
	for _, root := range []string{s.CoreRoot, s.OverlayRoot} {
		path, err := storage.CanonicalWritePath(root)
		if err != nil {
			return nil, err
		}
		canonical := path
		for {
			identity, err := storage.SnapshotDirectory(path)
			if err == nil {
				identities = append(identities, storageRoot{DirectoryIdentity: *identity, Root: canonical})
				break
			}
			if root == s.CoreRoot || !os.IsNotExist(err) || filepath.Dir(path) == path {
				return nil, err
			}
			path = filepath.Dir(path)
		}
	}
	return identities, nil
}
func Handle(input []byte) (output []byte) {
	var envelope struct {
		ID      json.RawMessage `json:"id"`
		Request Request         `json:"request"`
	}
	encode := func(reply Reply) []byte {
		data, _ := json.Marshal(map[string]any{"id": envelope.ID, "reply": map[string]any{"value": reply}})
		return data
	}
	defer func() {
		if panicValue := recover(); panicValue != nil {
			output = encode(Reply{Error: fmt.Sprint(panicValue)})
		}
	}()
	if err := json.Unmarshal(input, &envelope); err != nil {
		return encode(Reply{Error: err.Error()})
	}
	return encode(Run(envelope.Request))
}
