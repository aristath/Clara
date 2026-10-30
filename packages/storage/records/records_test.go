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

func TestTypeScriptEnvelope(t *testing.T) {
	// Captured with JSON.stringify + node:crypto, including ordered keys and WTF-8.
	const source = `{"revision":3,"value":{"2":"two","z":"☃","a":[1e-7,0,"\ud800"],"nested":{"b":1,"a":2}},"checksum":"9265015a569537d98658715abe21eb2878a2562bcc51441c52b99f25f0742941"}`
	value, err := jsonvalue.Decode([]byte(source))
	if err != nil {
		t.Fatal(err)
	}
	record, err := Parse(value)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(jsonvalue.Encode(Envelope(record.Get("value"), 3))); got != source {
		t.Fatalf("envelope changed: %s", got)
	}
	path := filepath.Join(t.TempDir(), "record.json")
	if err := Write(path, record); err != nil {
		t.Fatal(err)
	}
	read, err := Read(path)
	if err != nil || string(jsonvalue.Encode(read)) != source {
		t.Fatalf("read: %v %s", err, jsonvalue.Encode(read))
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
