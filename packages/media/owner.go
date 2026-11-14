package media

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"sync"

	process "github.com/aristath/go-process-runtime"
)

// Owner serializes catalogue operations. Codec work uses the same catalogue
// only when resolving a source or publishing; running a codec never holds it.
type Owner struct {
	// Set once at construction. Network reads run after releasing catalogue
	// ownership, so a slow image service cannot block healthy local media.
	ImageSource  func(context.Context, Record) (*os.File, error)
	mu           sync.Mutex
	engine       *Engine
	publications map[string]*publicationLock
}

type publicationLock struct {
	sync.Mutex
	users int
}

func NewOwner() *Owner { return &Owner{engine: NewEngine()} }

func (o *Owner) Run(q Record) (any, error) {
	return o.RunAdmitted(q, nil)
}

func (o *Owner) RunAdmitted(q Record, admitted func()) (any, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if admitted != nil {
		admitted()
	}
	return o.engine.Run(q)
}

// Prepare establishes read-only directory observations before the caller can
// dispatch a mutation. It creates no directories, records or publication IDs.
func (o *Owner) Prepare(q Record) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, key := range []string{"directory", "usersDirectory"} {
		if directory := text(q[key]); directory != "" {
			if err := o.engine.Catalog(directory).available(); err != nil {
				return err
			}
		}
	}
	if shared := text(q["sharedDirectory"]); shared != "" && text(q["op"]) != "upload-image" {
		ids := stringsIn(q["ids"])
		if id := text(q["id"]); id != "" {
			ids = append(ids, id)
		}
		needed := len(ids) == 0
		for _, id := range ids {
			row, err := o.engine.Catalog(text(q["directory"])).Get(id)
			if err != nil {
				return err
			}
			needed = needed || row == nil
		}
		if needed {
			if err := o.engine.Catalog(shared).available(); err != nil {
				return err
			}
		}
	}
	if directory := text(q["usersDirectory"]); directory != "" {
		if err := o.engine.checkUserRoots(directory); err != nil {
			return err
		}
	}
	switch text(q["op"]) {
	case "has-deletion", "begin-delete", "finish-delete", "read-deletion", "ack-delete-backend", "complete-delete":
		if directory := text(q["directory"]); directory != "" {
			return o.engine.Catalog(filepath.Join(directory, ".deletions")).available()
		}
	}
	return nil
}

func (o *Owner) Visible(q Record, id string) ([]VisibleRecord, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.engine.Visible(q, id)
}

func (o *Owner) Publish(directory string, input io.Reader, options Record, now float64) (Record, error) {
	directory, err := filepath.Abs(directory)
	if err != nil {
		return nil, err
	}
	key := directory + "\x00" + text(options["id"])
	o.mu.Lock()
	if o.publications == nil {
		o.publications = map[string]*publicationLock{}
	}
	lock := o.publications[key]
	if lock == nil {
		lock = &publicationLock{}
		o.publications[key] = lock
	}
	lock.users++
	o.mu.Unlock()
	lock.Lock()
	defer func() {
		lock.Unlock()
		o.mu.Lock()
		defer o.mu.Unlock()
		lock.users--
		if lock.users == 0 {
			delete(o.publications, key)
		}
	}()
	c, err := o.preparePublication(directory, options)
	if err != nil {
		return nil, err
	}
	o.mu.Lock()
	root, err := c.openRoot()
	o.mu.Unlock()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	// Bytes have exclusive immutable paths. Serialize only metadata publication,
	// so a slow upload cannot block catalogue queries or unrelated uploads.
	return c.publish(root, input, options, now, func(record Record, existing bool) error {
		o.mu.Lock()
		defer o.mu.Unlock()
		return c.commitPublication(record, existing)
	})
}

func (o *Owner) PreparePublication(directory string, options Record) error {
	_, err := o.preparePublication(directory, options)
	return err
}

func (o *Owner) preparePublication(directory string, options Record) (*Catalog, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	c := o.engine.Catalog(directory)
	err := c.preparePublication(options)
	return c, err
}

func (o *Owner) Process(ctx context.Context, q Record, controls <-chan process.Control, emit func(process.Event) bool) (any, error) {
	return o.ProcessWithPublication(ctx, q, controls, emit, nil)
}

// beforePublish retains newly created directory observations with the execution
// host before any derived bytes can be accepted into that collection.
func (o *Owner) ProcessWithPublication(ctx context.Context, q Record, controls <-chan process.Control, emit func(process.Event) bool, beforePublish func() error) (any, error) {
	return processMedia(ctx, q, controls, emit, processingOwner{o, beforePublish})
}

type processingOwner struct {
	*Owner
	beforePublish func() error
}

func (o processingOwner) Publish(directory string, input io.Reader, options Record, now float64) (Record, error) {
	if err := o.PreparePublication(directory, options); err != nil {
		return nil, err
	}
	if o.beforePublish != nil {
		if err := o.beforePublish(); err != nil {
			return nil, err
		}
	}
	return o.Owner.Publish(directory, input, options, now)
}
