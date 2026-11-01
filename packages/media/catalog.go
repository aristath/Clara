package media

import (
	"fmt"
	storage "github.com/aristath/go-storage"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

type signature struct {
	size, mtime, ctime int64
	inode              uint64
	state              string
}

func fileSignature(path string) signature {
	i, e := storage.Lstat(path)
	if e != nil {
		if os.IsNotExist(e) {
			return signature{state: "missing"}
		}
		return signature{state: "unreadable"}
	}
	s := signature{size: i.Size(), mtime: i.ModTime().UnixNano()}
	if stat, ok := i.Sys().(*syscall.Stat_t); ok {
		s.inode = stat.Ino
		s.ctime = stat.Ctim.Sec*1e9 + stat.Ctim.Nsec
	}
	return s
}

type Catalog struct {
	Directory  string
	records    map[string]Record
	signatures map[string]signature
	warnings   map[string]bool
	order      []string
	dirty      bool
	scannedAt  float64
}

func NewCatalog(directory string) *Catalog {
	return &Catalog{Directory: directory, records: map[string]Record{}, signatures: map[string]signature{}, warnings: map[string]bool{}, dirty: true, scannedAt: -1e30}
}
func (c *Catalog) Path(id string) (string, error) {
	if !SafeName(id) {
		return "", fmt.Errorf("Invalid asset ID")
	}
	return filepath.Join(c.Directory, id+".meta.json"), nil
}
func (c *Catalog) warn(id string) {
	if c.warnings[id] {
		return
	}
	c.warnings[id] = true
	fmt.Fprintf(os.Stderr, "Media metadata unavailable for %s in %s; the record was excluded.\n", id, c.Directory)
}
func (c *Catalog) forget(id string) {
	delete(c.records, id)
	for i, s := range c.order {
		if s == id {
			c.order = append(c.order[:i], c.order[i+1:]...)
			break
		}
	}
}
func (c *Catalog) set(id string, r Record) {
	if _, ok := c.records[id]; !ok {
		c.order = append(c.order, id)
	}
	c.records[id] = r
}
func (c *Catalog) read(id string) (Record, error) {
	path, e := c.Path(id)
	if e != nil {
		return nil, e
	}
	if e = RealDirectory(c.Directory); e != nil {
		return nil, e
	}
	sig := fileSignature(path)
	if prior, ok := c.signatures[id]; ok && prior == sig {
		return c.records[id], nil
	}
	c.signatures[id] = sig
	r, e := readRecord(path, id)
	if e != nil {
		c.forget(id)
		if !os.IsNotExist(e) {
			c.warn(id)
		}
		return nil, nil
	}
	c.set(id, r)
	delete(c.warnings, id)
	return r, nil
}
func (c *Catalog) Get(id string) (Record, error) {
	if !SafeName(id) {
		return nil, nil
	}
	r, e := c.read(id)
	if r != nil && boolean(r["deleted"]) {
		return nil, e
	}
	return cloneRecord(r), e
}
func (c *Catalog) List(now float64) ([]Record, error) {
	if c.dirty || now-c.scannedAt >= 1000 {
		if e := c.refresh(now, false); e != nil {
			return nil, e
		}
	}
	return c.visibleRecords(), nil
}
func (c *Catalog) visibleRecords() []Record {
	out := []Record{}
	for _, id := range c.order {
		r := c.records[id]
		if !boolean(r["deleted"]) {
			out = append(out, cloneRecord(r))
		}
	}
	return out
}
func (c *Catalog) refresh(now float64, strict bool) error {
	if e := RealDirectory(c.Directory); e != nil {
		return e
	}
	entries, e := storage.ReadDir(c.Directory)
	if e != nil {
		if strict && !os.IsNotExist(e) {
			return e
		}
		if os.IsNotExist(e) {
			c.records = map[string]Record{}
			c.signatures = map[string]signature{}
			c.order = nil
		} else {
			c.warn("catalogue")
		}
		c.scannedAt = now
		return nil
	}
	read := c.read
	if strict {
		// Validate the complete deletion inventory before changing the catalog or
		// finishing tombstones. Reconciliation reuses these reads and signatures.
		type observed struct {
			record    Record
			signature signature
		}
		snapshot := map[string]observed{}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".meta.json") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".meta.json")
			path := filepath.Join(c.Directory, entry.Name())
			sig := fileSignature(path)
			r, err := readRecord(path, id)
			if err != nil {
				return err
			}
			snapshot[id] = observed{r, sig}
		}
		read = func(id string) (Record, error) {
			entry := snapshot[id]
			c.set(id, entry.record)
			c.signatures[id] = entry.signature
			delete(c.warnings, id)
			return entry.record, nil
		}
	}
	ids := map[string]bool{}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".meta.json") {
			continue
		}
		id := strings.TrimSuffix(entry.Name(), ".meta.json")
		if !SafeName(id) {
			continue
		}
		ids[id] = true
		r, e := read(id)
		if e != nil {
			return e
		}
		if r != nil && boolean(r["deleted"]) {
			if e := c.finishDeletion(r); e != nil {
				c.warn(id)
			}
		}
	}
	for id := range c.records {
		if !ids[id] {
			c.forget(id)
			delete(c.signatures, id)
		}
	}
	c.dirty = false
	c.scannedAt = now
	return nil
}
func (c *Catalog) save(r Record, exclusive bool) error {
	id := text(r["id"])
	if e := Validate(r, id); e != nil {
		return e
	}
	path, e := c.Path(id)
	if e != nil {
		return e
	}
	data, e := encode(r)
	if e != nil {
		return e
	}
	normalized, e := ParseRecord(data, id)
	if e != nil {
		return e
	}
	published, e := atomicWrite(path, append(data, '\n'), exclusive)
	if published {
		c.set(id, normalized)
		delete(c.signatures, id)
		delete(c.warnings, id)
		c.dirty = true
	}
	if e != nil && published {
		return &PublishedError{e}
	}
	return e
}
func (c *Catalog) Create(r Record) error {
	id := text(r["id"])
	if e := Validate(r, id); e != nil {
		return e
	}
	old, e := c.read(id)
	if e != nil {
		return e
	}
	if old != nil {
		return fmt.Errorf("Asset ID already exists")
	}
	return c.save(r, true)
}
func (c *Catalog) Update(id string, patch Record) (Record, error) {
	old, e := c.Get(id)
	if e != nil || old == nil {
		return nil, e
	}
	r := maps.Clone(old)
	maps.Copy(r, patch)
	r["id"] = id
	return r, c.save(r, false)
}
func (c *Catalog) Delete(id string) (bool, error) {
	if !SafeName(id) {
		return false, nil
	}
	r, e := c.read(id)
	if e != nil || r == nil {
		return false, e
	}
	r = maps.Clone(r)
	r["deleted"] = true
	if e = c.save(r, false); e != nil {
		return false, e
	}
	return true, c.finishDeletion(r)
}
func (c *Catalog) finishDeletion(r Record) error {
	id := text(r["id"])
	if e := removeFile(filepath.Join(c.Directory, text(r["storageKey"]))); e != nil && !os.IsNotExist(e) {
		return e
	}
	if e := flushDirectory(c.Directory); e != nil {
		return e
	}
	path, _ := c.Path(id)
	if e := removeFile(path); e != nil && !os.IsNotExist(e) {
		return e
	}
	if e := flushDirectory(c.Directory); e != nil {
		return e
	}
	c.forget(id)
	delete(c.signatures, id)
	return nil
}
func cloneRecord(r Record) Record {
	if r == nil {
		return nil
	}
	out := Record{}
	for key, value := range r {
		out[key] = cloneValue(value)
	}
	return out
}
func cloneValue(value any) any {
	switch v := value.(type) {
	case Record:
		return cloneRecord(v)
	case map[string]any:
		return cloneRecord(Record(v))
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = cloneValue(item)
		}
		return out
	default:
		return value
	}
}
