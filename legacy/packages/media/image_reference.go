package media

import (
	"encoding/hex"
	"errors"
	"reflect"
)

// An app-owned image stores a protected identity, never a caller-supplied URL or
// another copy of its bytes. The application supplies authenticated reads.
func validImageReference(r Record) bool {
	ref := object(r["imageApp"])
	if ref == nil || len(ref) != 2 || !backendID.MatchString(text(ref["jobId"])) || !backendID.MatchString(text(ref["linkId"])) || text(r["storageKey"]) != "" || text(r["mimeType"]) != "image/png" {
		return false
	}
	hash, err := hex.DecodeString(text(r["sha256"]))
	return err == nil && len(hash) == 32 && number(r["sizeBytes"]) > 0 && number(r["width"]) > 0 && number(r["height"]) > 0
}

func (c *Catalog) RegisterImageReference(value Record) (Record, error) {
	r := cloneRecord(value)
	if !validImageReference(r) {
		return nil, errors.New("An image reference requires its app job, retention link and verified output identity")
	}
	id := text(r["id"])
	if err := Validate(r, id); err != nil {
		return nil, err
	}
	previous, err := c.observedRecord(id)
	if err != nil {
		return nil, err
	}
	if previous != nil {
		if boolean(previous["deleted"]) || previous["sha256"] != r["sha256"] || !reflect.DeepEqual(previous["imageApp"], r["imageApp"]) {
			return nil, errors.New("The media identity already refers to a different or deleted image")
		}
		return cloneRecord(previous), c.flush()
	}
	if err := c.save(r, true); err != nil {
		return nil, err
	}
	return cloneRecord(r), nil
}
