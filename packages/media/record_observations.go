package media

import (
	"errors"
	"fmt"

	storage "github.com/aristath/go-storage"
)

var ErrRecordUnavailable = errors.New("Known media record is unavailable; restore its saved metadata and bytes before resuming")
var ErrPublicationDeleted = errors.New("Media publication was deleted; its saved identity cannot be reused")

// Observed reads serve retained operations. Ordinary library scans still isolate
// damaged records so one bad sidecar cannot hide healthy media.
func (c *Catalog) observedRecord(id string) (Record, error) {
	row, err := c.Get(id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		switch c.signatures[id].state {
		case "deleted":
			return nil, ErrPublicationDeleted
		case "observed", "unavailable":
			return nil, ErrRecordUnavailable
		}
		return nil, nil
	}
	if validImageReference(row) {
		return row, nil
	}
	root, err := c.openRoot()
	if err != nil {
		return nil, err
	}
	defer root.Close()
	file, err := storage.OpenRegularFileInRoot(root, text(row["storageKey"]))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrRecordUnavailable, err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() != int64(number(row["sizeBytes"])) {
		return nil, ErrRecordUnavailable
	}
	return row, nil
}

// These are compact observations from the existing catalogue cache, not another
// index or durable store. They travel with the owner's directory observations.
func (o *Owner) RecordObservations() map[string]map[string]string {
	o.mu.Lock()
	defer o.mu.Unlock()
	result := map[string]map[string]string{}
	for directory, c := range o.engine.catalogs {
		rows := map[string]string{}
		for id, row := range c.records {
			rows[id] = "observed"
			if boolean(row["deleted"]) {
				rows[id] = "deleted"
			}
		}
		for id, sig := range c.signatures {
			if sig.state == "observed" || sig.state == "unavailable" || sig.state == "deleted" {
				rows[id] = sig.state
			}
		}
		if len(rows) > 0 {
			result[directory] = rows
		}
	}
	return result
}

func (o *Owner) ObserveRecords(snapshot map[string]map[string]string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for directory, rows := range snapshot {
		c := o.engine.Catalog(directory)
		for id, state := range rows {
			if !SafeName(id) || (state != "observed" && state != "unavailable" && state != "deleted") {
				continue
			}
			current, known := c.signatures[id]
			if c.records[id] == nil && (!known || current.state == "missing") {
				c.signatures[id] = signature{state: state}
			}
		}
	}
}

// Preserve an explicit retirement through a lost final directory-flush reply.
// A newly published explicit operation clears it through the ordinary save path.
func (c *Catalog) retire(id string) { c.signatures[id] = signature{state: "deleted"} }
