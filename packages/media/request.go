package media

import (
	"encoding/base64"
	"errors"
	"path/filepath"
	"syscall"
)

type Engine struct{ catalogs map[string]*Catalog }

func NewEngine() *Engine { return &Engine{catalogs: map[string]*Catalog{}} }
func (e *Engine) Catalog(directory string) *Catalog {
	directory, _ = filepath.Abs(directory)
	c := e.catalogs[directory]
	if c == nil {
		c = NewCatalog(directory)
		e.catalogs[directory] = c
	}
	return c
}
func (e *Engine) Run(q Record) (any, error) {
	op := text(q["op"])
	switch op {
	case "archive-list", "archive-get", "archive-prepare-update", "archive-publish-update", "archive-prepare-delete", "archive-delete":
		return e.archive(q)
	case "asset", "asset-path", "asset-file", "asset-provenance", "asset-sha", "asset-details", "library-details", "asset-update":
		return e.Asset(q)
	case "asset-list":
		return e.Assets(q)
	case "library-page":
		return e.LibraryPage(q)
	case "visible":
		if value, exists := q["id"]; exists && !SafeName(text(value)) {
			return []VisibleRecord{}, nil
		}
		return e.Visible(q, text(q["id"]))
	case "library":
		return e.Library(q)
	case "tags":
		return e.Tags(q)
	}
	directory := text(q["directory"])
	if directory == "" {
		return nil, errors.New("Media directory is required")
	}
	c := e.Catalog(directory)
	id := text(q["id"])
	now := number(q["now"])
	switch op {
	case "register-image-reference":
		return c.RegisterImageReference(object(q["record"]))
	case "find-reusable":
		return c.FindReusable(text(q["hash"]), int64(number(q["size"])), text(q["mimeType"]), text(q["sourcePath"]), now)
	case "publication-record":
		return c.observedRecord(id)
	case "get":
		return c.Get(id)
	case "update":
		return c.Update(id, object(q["patch"]))
	case "reuse-asset":
		data, err := base64.StdEncoding.DecodeString(text(q["data"]))
		if err != nil {
			return nil, err
		}
		value, err := c.Reuse(data, object(q["options"]), text(q["sourcePath"]), now)
		if err != nil {
			return nil, err
		}
		return AssetFromRecord(value, false), nil
	default:
		return e.deletionRequest(q)
	}
}

// ErrorReply preserves native media failure facts for the application's replies.
func ErrorReply(err error) Record {
	reply := Record{"error": err.Error()}
	var published *PublishedError
	if errors.As(err, &published) {
		reply["published"] = true
		reply["error"] = published.Cause.Error()
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		reply["errno"] = -int(errno)
	}
	if errors.Is(err, ErrInUse) {
		reply["code"] = "MEDIA_IN_USE"
	}
	var unsupported *UnsupportedImageFormatError
	if errors.As(err, &unsupported) {
		reply["code"] = "UNSUPPORTED_IMAGE_FORMAT"
	}
	var missing *AssetNotFoundError
	if errors.As(err, &missing) {
		reply["code"] = "ASSET_NOT_FOUND"
	}
	return reply
}
