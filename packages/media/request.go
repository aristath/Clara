package media

import (
	"encoding/base64"
	"errors"
	"fmt"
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
	case "classify-derived":
		return e.classifyDerived(q)
	case "model-image-conversion":
		return convertible(text(q["mimeType"])), nil
	case "safe-name":
		return SafeName(text(q["value"])), nil
	case "filename":
		return Filename(q["value"])
	case "labels":
		return Labels(q["value"], text(q["field"]))
	case "facts":
		data, err := base64.StdEncoding.DecodeString(text(q["data"]))
		if err != nil {
			return nil, err
		}
		return Record{"mimeType": Sniff(data), "dimensions": Dimensions(data, text(q["mimeType"]))}, nil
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
	case "get":
		return c.Get(id)
	case "update":
		return c.Update(id, object(q["patch"]))
	case "invalidate":
		c.dirty = true
		return nil, nil
	case "close":
		delete(e.catalogs, c.Directory)
		return nil, nil
	case "reuse":
		opts := object(q["options"])
		data, err := base64.StdEncoding.DecodeString(text(q["data"]))
		if err != nil {
			return nil, err
		}
		return c.Reuse(data, opts, text(q["sourcePath"]), now)
	default:
		return e.deletionRequest(q)
	}
}
func Reply(value any, err error) []byte {
	reply := Record{"value": value}
	if err != nil {
		reply = Record{"error": err.Error()}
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
	}
	data, e := encode(reply)
	if e != nil {
		return []byte(fmt.Sprintf(`{"error":%q}`, e.Error()))
	}
	return data
}
func (e *Engine) Request(input []byte) (output []byte) {
	defer func() {
		if p := recover(); p != nil {
			output = Reply(nil, fmt.Errorf("%v", p))
		}
	}()
	var q Record
	if err := decode(input, &q); err != nil {
		return Reply(nil, err)
	}
	if q == nil {
		return Reply(nil, errors.New("Expected media request"))
	}
	value, err := e.Run(q)
	return Reply(value, err)
}
