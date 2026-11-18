package records

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/aristath/go-storage/jsonvalue"
)

func TestDigestUsesNodeUTF8Encoding(t *testing.T) {
	value, err := jsonvalue.Decode([]byte(`"\ud800\ud800"`))
	if err != nil {
		t.Fatal(err)
	}
	if got := Digest(value.(string)); got != "52793f8dc1d85e409f8c88be99d8b31d58f676246340150f406289e04a11151e" {
		t.Fatalf("opaque ID hash changed: %s", got)
	}
}

func TestReadDistinguishesAbsentDamagedAndSymlink(t *testing.T) {
	dir := t.TempDir()
	_, err := Read(filepath.Join(dir, "absent"))
	var unavailable *Error
	if !errors.As(err, &unavailable) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing cause lost: %v", err)
	}
	path := filepath.Join(dir, "damaged")
	if err := os.WriteFile(path, []byte(`{"revision":3,"value":{},"checksum":"wrong"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = Read(path); err == nil || errors.Is(err, os.ErrNotExist) {
		t.Fatalf("damaged treated as absent: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err = Read(link); err == nil {
		t.Fatal("followed record symlink")
	}
}

func TestWriteReportsPostPublicationFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "record")
	failure := errors.New("directory flush interrupted")
	published, err := WriteWith(path, Envelope(jsonvalue.New("result", "retained"), 1), os.Rename, func(file *os.File) error {
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if info.IsDir() {
			return failure
		}
		return file.Sync()
	})
	if !published || !errors.Is(err, failure) {
		t.Fatalf("publication result lost: %v %v", published, err)
	}
	if _, err := Read(path); err != nil {
		t.Fatal(err)
	}
}
