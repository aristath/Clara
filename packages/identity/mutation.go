package identity

import (
	"errors"
	"os"
	"reflect"
	"syscall"

	storage "github.com/aristath/go-storage"
)

// Core retains the prepared revision across a worker restart. The revision itself
// is the publication receipt; recovery needs no sidecar, journal or marker file.
type Plan struct {
	Directory string                     `json:"directory"`
	Storage   *storage.DirectoryIdentity `json:"storage"`
	Target    string                     `json:"target"`
	User      string                     `json:"user"`
	Expected  int64                      `json:"expected"`
	Revision  *Revision                  `json:"revision"`
	NoOp      bool                       `json:"noOp"`
	Seed      bool                       `json:"seed"`
}

func pendingStorage(err error) error {
	if requiresInputChange(err) {
		return err
	}
	return &Error{"IDENTITY_STORAGE_UNAVAILABLE", err.Error()}
}

func version(r *Revision) int64 {
	if r == nil {
		return 0
	}
	return r.Version
}
func (s *Store) prepareDefinition(value any, expectedValue any, user string, force bool) (*Plan, error) {
	d, err := Validate(value)
	if err != nil {
		return nil, err
	}
	user, err = s.Owner("soul", user)
	if err != nil {
		return nil, err
	}
	current, next, err := s.readCurrent("soul", user)
	if err != nil {
		return nil, err
	}
	if !force && current != nil && sameDefinition(current.SoulDefinition, d) {
		return &Plan{NoOp: true, Revision: current}, nil
	}
	expected, err := integer(expectedValue, "Starting version")
	if err != nil {
		return nil, err
	}
	if expected != version(current) {
		return nil, conflict()
	}
	dir, err := s.Directory("soul", user)
	if err != nil {
		return nil, err
	}
	return &Plan{Directory: dir, Target: "soul", User: user, Expected: expected, Revision: &Revision{Version: next, UpdatedAt: s.Now, Content: d.Compose("chat"), SoulDefinition: d}}, nil
}
func (s *Store) prepareText(target, content string, expectedValue any, user string, force bool) (*Plan, error) {
	inner := target == "soul" && user == "clara"
	owner, err := s.Owner(target, user)
	if err != nil {
		return nil, err
	}
	dir, err := s.Directory(target, owner)
	if err != nil {
		return nil, err
	}
	current, next, err := s.readCurrent(target, owner)
	if err != nil {
		return nil, err
	}
	if !force && !inner && current != nil && current.Content == content {
		return &Plan{NoOp: true, Revision: current}, nil
	}
	expected, err := integer(expectedValue, "Starting version")
	if err != nil {
		return nil, err
	}
	if expected != version(current) {
		return nil, conflict()
	}
	if target == "soul" {
		if current != nil && !current.SoulDefinition.coreOnly() {
			return nil, invalid("This SOUL has multiple modules or context-specific compositions. Whole-document replacement is unavailable; edit its modules together instead. Use read_identity and propose_identity_edit; read soul-modules.md.")
		}
		d := CoreDefinition(content)
		if current != nil {
			d = current.SoulDefinition
		}
		name := Core
		if inner {
			name = InnerCore
		}
		// Private CORE edits check their starting version before the no-op,
		// unlike the whole-document no-op above.
		if !force && current != nil && d.Modules[name] == content {
			return &Plan{NoOp: true, Revision: current}, nil
		}
		d.Modules[name] = content
		return &Plan{Directory: dir, Target: target, User: owner, Expected: expected, Revision: &Revision{Version: next, UpdatedAt: s.Now, Content: d.Compose("chat"), SoulDefinition: d}}, nil
	}
	return &Plan{Directory: dir, Target: target, User: owner, Expected: expected, Revision: &Revision{Version: next, UpdatedAt: s.Now, Content: content}}, nil
}
func (s *Store) Prepare(q Request) (*Plan, error) {
	p, err := s.prepare(q)
	if err != nil || p.NoOp {
		return p, err
	}
	// Establish even a first profile's directory before retaining its identity.
	// Recovery must never recreate a missing/replaced store in Publish.
	if err = storage.MkdirAllDurable(p.Directory, 0700, (*os.File).Sync); err != nil {
		return nil, pendingStorage(err)
	}
	p.Storage, err = storage.SnapshotDirectory(p.Directory)
	if err != nil {
		return nil, pendingStorage(err)
	}
	return p, nil
}
func (s *Store) prepare(q Request) (*Plan, error) {
	expected := q.Expected
	switch q.Action {
	case "save":
		content, ok := q.Content.(string)
		if !ok {
			return nil, errors.New("Identity content must contain text")
		}
		return s.prepareText(q.Target, content, expected, s.User, q.Force)
	case "save-definition":
		return s.prepareDefinition(q.Definition, expected, s.User, q.Force)
	case "restore":
		dir, err := s.Directory(q.Target, s.User)
		if err != nil {
			return nil, err
		}
		n, err := integer(q.Version, "Revision version")
		if err != nil {
			return nil, err
		}
		r, err := ReadRevision(dir, n)
		if err != nil {
			return nil, err
		}
		if q.Target == "soul" {
			return s.prepareDefinition(r.SoulDefinition, expected, s.User, true)
		}
		return s.prepareText(q.Target, r.Content, expected, s.User, true)
	case "seed":
		dir, err := s.Directory("soul", s.User)
		if err != nil {
			return nil, err
		}
		ns, err := numbers(dir)
		if err != nil {
			return nil, err
		}
		if len(ns) > 0 {
			return &Plan{NoOp: true}, nil
		}
		content, err := readText(q.SeedPath, "Seed must be a regular file")
		if err != nil {
			return nil, err
		}
		p, err := s.prepareDefinition(CoreDefinition(content), 0, s.User, false)
		if p != nil {
			p.Seed = true
		}
		return p, err
	}
	return nil, errors.New("Unknown identity mutation")
}
func (s *Store) Publish(p *Plan, recovering bool) (*Revision, bool, error) {
	if p == nil {
		return nil, false, errors.New("An identity publication requires its prepared revision")
	}
	if p.NoOp {
		return p.Revision, false, nil
	}
	if p.Revision == nil {
		return nil, false, errors.New("Invalid identity revision")
	}
	if err := p.Storage.Check(); err != nil {
		return nil, false, pendingStorage(err)
	}
	path := revisionPath(p.Directory, p.Revision.Version)
	if p.Target == "soul" {
		path = soulPath(p.Directory, p.Revision.Version)
	}
	if recovering {
		saved, err := ReadRevision(p.Directory, p.Revision.Version)
		if err == nil && reflect.DeepEqual(saved, p.Revision) {
			return p.Revision, true, storage.ConfirmPublication(path)
		}
		if err != nil {
			// A missing receipt can mean publication never ran. An existing
			// but unreadable receipt leaves its outcome unknown, not conflicting.
			if !os.IsNotExist(err) {
				return nil, false, pendingStorage(err)
			}
			exists, checkErr := storage.Exists(path)
			if checkErr != nil {
				return nil, false, pendingStorage(checkErr)
			}
			if exists {
				return nil, false, pendingStorage(err)
			}
		}
	}
	current, err := s.Read(p.Target, p.User)
	if err != nil {
		return nil, false, pendingStorage(err)
	}
	if version(current) < p.Expected {
		return nil, false, &Error{"IDENTITY_STORAGE_UNAVAILABLE", "The starting identity revision is unavailable; restore it to resume the pending edit"}
	}
	if version(current) != p.Expected {
		if p.Seed {
			return nil, false, nil
		}
		return nil, false, conflict()
	}
	var published bool
	if p.Target == "soul" {
		published, err = WriteSoul(p.Directory, p.Revision)
	} else {
		published, err = WriteRevision(p.Directory, p.Revision)
	}
	if err != nil {
		if errors.Is(err, os.ErrExist) || errors.Is(err, syscall.ENOTEMPTY) {
			err = conflict()
		}
		var domain *Error
		if p.Seed && errors.As(err, &domain) && domain.Code == "IDENTITY_CONFLICT" {
			return nil, false, nil
		}
		return nil, published, err
	}
	return p.Revision, published, nil
}
