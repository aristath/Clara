// Package records reads and publishes Clara's checksummed JSON file records.
package records

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/aristath/go-storage"
	"github.com/aristath/go-storage/jsonvalue"
)

// Error distinguishes unavailable or damaged storage from an ordinary domain error.
// The original filesystem error remains available through errors.Is/As.
type Error struct {
	Message string
	Cause   error
}

func (e *Error) Error() string { return e.Message }
func (e *Error) Unwrap() error { return e.Cause }

func Digest(value string) string {
	// node:crypto encodes JavaScript strings as UTF-8, replacing each unmatched
	// surrogate. The ordered codec retains those code units as WTF-8 internally.
	if !utf8.ValidString(value) {
		var text strings.Builder
		for len(value) > 0 {
			r, size := jsonvalue.Rune(value)
			value = value[size:]
			if r >= 0xd800 && r <= 0xdfff {
				r = utf8.RuneError
			}
			text.WriteRune(r)
		}
		value = text.String()
	}
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])
}

func Envelope(value any, revision float64) *jsonvalue.Object {
	return jsonvalue.New("revision", revision, "value", value, "checksum", Digest(string(jsonvalue.Encode(value))))
}

func Parse(value any) (*jsonvalue.Object, error) {
	record, ok := value.(*jsonvalue.Object)
	if !ok || record == nil {
		return nil, &Error{Message: "Invalid file record checksum/version"}
	}
	revision, numeric := record.Get("revision").(float64)
	if !numeric || math.IsNaN(revision) || math.IsInf(revision, 0) || revision < 0 || revision > 9007199254740991 || math.Trunc(revision) != revision || !record.Has("value") || record.Get("checksum") != Digest(string(jsonvalue.Encode(record.Get("value")))) {
		return nil, &Error{Message: "Invalid file record checksum/version"}
	}
	return record, nil
}

// ReadJSON never treats an unavailable record as absent or empty.
func ReadJSON(path string) (any, error) {
	if err := storage.RealDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("File records must be regular files")
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, err
	}
	return jsonvalue.Decode(data)
}

func Read(path string) (*jsonvalue.Object, error) {
	value, err := ReadJSON(path)
	if err == nil {
		value, err = Parse(value)
	}
	if err != nil {
		return nil, &Error{Message: "File record unavailable: " + path, Cause: err}
	}
	return value.(*jsonvalue.Object), nil
}

func Write(path string, record *jsonvalue.Object) error {
	_, err := WriteWith(path, record, os.Rename, func(file *os.File) error { return file.Sync() })
	return err
}

// WriteWith exposes the existing publication/flush boundary to owner fault tests.
func WriteWith(path string, record *jsonvalue.Object, publish func(string, string) error, sync func(*os.File) error) (bool, error) {
	if _, err := Parse(record); err != nil {
		return false, err
	}
	return storage.AtomicWrite(path, append(jsonvalue.Encode(record), '\n'), publish, sync)
}
