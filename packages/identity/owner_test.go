package identity

import (
	"path/filepath"
	"testing"
)

func TestApplicationOwnerChecksBothDraftsBeforePublishingEither(t *testing.T) {
	q := Request{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1"}
	owner := &Owner{}
	mutations := []Request{{Action: "save", Target: "soul", Content: "soul", Expected: "0"}, {Action: "save", Target: "user", Content: "user", Expected: "1"}}
	reply := owner.Mutate(q, mutations, nil)
	if reply.Code != "IDENTITY_CONFLICT" {
		t.Fatalf("missing second-draft conflict: %+v", reply)
	}
	q.Op, q.Target = "read", "soul"
	if read := Run(q); read.Error != "" || read.Result.(*Revision) != nil {
		t.Fatalf("first draft published before validating second: %+v", read)
	}
	mutations[1].Expected = "0"
	reply = owner.Mutate(q, mutations, nil)
	if reply.Error != "" || len(reply.Result.([]any)) != 2 {
		t.Fatalf("combined save failed: %+v", reply)
	}
	for _, target := range []string{"soul", "user"} {
		q.Target = target
		read := Run(q)
		if read.Error != "" || read.Result.(*Revision).Content != target {
			t.Fatalf("wrong saved %s: %+v", target, read)
		}
	}
}
