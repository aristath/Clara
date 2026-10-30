package media

import (
	"errors"
	"os"
	"syscall"
	"testing"
)

func TestPublishedReplyRetainsFilesystemCause(t *testing.T) {
	cause := &os.PathError{Op: "sync", Path: "assets", Err: syscall.EIO}
	err := &PublishedError{Cause: cause}
	if !errors.Is(err, syscall.EIO) {
		t.Fatal("published error lost its filesystem cause")
	}
	var reply Record
	if e := decode(Reply(nil, err), &reply); e != nil {
		t.Fatal(e)
	}
	if !boolean(reply["published"]) || text(reply["error"]) != cause.Error() || number(reply["errno"]) != -float64(syscall.EIO) {
		t.Fatalf("published reply lost its filesystem cause: %v", reply)
	}
}

func TestReplyRetainsFilesystemErrnos(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.EEXIST, syscall.ENOSPC, syscall.ENOTDIR, syscall.ENOENT, syscall.EPERM, syscall.EACCES, syscall.EIO, syscall.EROFS} {
		for _, err := range []error{&os.PathError{Op: "open", Path: "asset", Err: errno}, &os.LinkError{Op: "link", Old: "temporary", New: "asset", Err: errno}} {
			var reply Record
			if e := decode(Reply(nil, err), &reply); e != nil {
				t.Fatal(e)
			}
			if number(reply["errno"]) != -float64(errno) {
				t.Fatalf("%v: %v", err, reply)
			}
		}
	}
	var reply Record
	decode(Reply(nil, ErrInUse), &reply)
	if text(reply["code"]) != "MEDIA_IN_USE" {
		t.Fatal(reply)
	}
}
