package identity

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func completeIdentityStep(t *testing.T, owner *Owner, q Request) Reply {
	t.Helper()
	reply := owner.Step(q)
	if reply.Error != "" {
		t.Fatalf("preparation: %+v", reply)
	}
	q.Op, q.Plan = "publish", reply.Plan
	reply = owner.Step(q)
	if reply.Error != "" {
		t.Fatalf("publication: %+v", reply)
	}
	return reply
}

func TestIdentityContinuationUsesItsRevisionAfterNewerWritesAndReplacement(t *testing.T) {
	q := Request{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1", CallID: "first", Op: "mutate", Action: "save", Target: "user", Content: "first", Expected: "0"}
	owner := &Owner{}
	prepared := owner.Step(q)
	if prepared.Error != "" || prepared.Plan == nil {
		t.Fatalf("preparation: %+v", prepared)
	}
	if retry := owner.Step(q); !reflect.DeepEqual(retry.Plan, prepared.Plan) {
		t.Fatal("lost prepare reply allocated another revision")
	}
	publication := q
	publication.Op, publication.Plan = "publish", prepared.Plan
	saved := owner.Step(publication)
	if saved.Error != "" {
		t.Fatal(saved.Error)
	}
	newer := q
	newer.CallID, newer.Content, newer.Expected = "newer", "newer", "1"
	completeIdentityStep(t, owner, newer)
	owner = &Owner{}
	publication.Recovering = true
	recovered := owner.Step(publication)
	if recovered.Error != "" || !reflect.DeepEqual(saved.Result, recovered.Result) {
		t.Fatalf("lost result: %+v", recovered)
	}
	read := q
	read.Op = "read"
	if current := Run(read); current.Result.(*Revision).Version != 2 || current.Result.(*Revision).Content != "newer" {
		t.Fatalf("newer edit changed: %+v", current)
	}
	if len(owner.calls) != 0 || len(owner.writes) != 0 {
		t.Fatal("settled continuation retained queue entries")
	}
}

func TestPrivateIdentityWriteAndCombinedEditorShareOneQueue(t *testing.T) {
	q := Request{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1", CallID: "tool", Op: "mutate", Action: "save", Target: "user", Content: "tool", Expected: float64(0)}
	owner := &Owner{}
	prepared := owner.Step(q)
	if prepared.Error != "" {
		t.Fatal(prepared.Error)
	}
	editor := make(chan Reply, 1)
	go func(request Request) {
		editor <- owner.Mutate(request, []Request{{Action: "save", Target: "soul", Content: "editor soul", Expected: float64(0)}, {Action: "save", Target: "user", Content: "editor user", Expected: float64(0)}}, nil)
	}(q)
	select {
	case result := <-editor:
		t.Fatalf("editor bypassed pending tool write: %+v", result)
	case <-time.After(20 * time.Millisecond):
	}
	q.Op, q.Plan = "publish", prepared.Plan
	if saved := owner.Step(q); saved.Error != "" {
		t.Fatal(saved.Error)
	}
	select {
	case result := <-editor:
		if result.Code != "IDENTITY_CONFLICT" {
			t.Fatalf("expected stale editor conflict: %+v", result)
		}
	case <-time.After(time.Second):
		t.Fatal("settled tool write did not release editor")
	}
	q.Op, q.Target = "read", "soul"
	if current := Run(q); current.Result.(*Revision) != nil {
		t.Fatal("conflicting editor partially published its SOUL")
	}
	if len(owner.calls) != 0 || len(owner.writes) != 0 {
		t.Fatal("completed editor retained queue entries")
	}
}

func TestIdentityRestoresPreparedQueueBeforeAnotherWrite(t *testing.T) {
	q := Request{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1", CallID: "first", Op: "mutate", Action: "save", Target: "user", Content: "first", Expected: float64(0)}
	prepared := (&Owner{}).Step(q)
	if prepared.Error != "" {
		t.Fatal(prepared.Error)
	}
	q.Op, q.Plan, q.Recovering = "publish", prepared.Plan, true
	owner := &Owner{}
	if reply := owner.Retain(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	later := q
	later.CallID, later.Op, later.Plan, later.Content = "second", "mutate", nil, "second"
	queued := make(chan Reply, 1)
	go func() { queued <- owner.Step(later) }()
	select {
	case reply := <-queued:
		t.Fatalf("restored plan did not reserve its queue: %+v", reply)
	case <-time.After(20 * time.Millisecond):
	}
	if reply := owner.Step(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	select {
	case reply := <-queued:
		if reply.Code != "IDENTITY_CONFLICT" {
			t.Fatalf("starting revision changed: %+v", reply)
		}
	case <-time.After(time.Second):
		t.Fatal("restored plan did not release its queue")
	}
}

func TestQueuedSeedingReportsEarlierRecoveryAndHealthyProfilesContinue(t *testing.T) {
	root := t.TempDir()
	seed := filepath.Join(root, "seed.md")
	if err := os.WriteFile(seed, []byte("seed soul"), 0600); err != nil {
		t.Fatal(err)
	}
	q := Request{UsersRoot: filepath.Join(root, "users"), User: "user-1", DefaultUser: "user-1", CallID: "first", Op: "mutate", Action: "save", Target: "user", Content: "first", Expected: float64(0)}
	owner := &Owner{}
	prepared := owner.Step(q)
	if prepared.Error != "" {
		t.Fatal(prepared.Error)
	}
	q.Op, q.Plan = "publish", prepared.Plan
	directory := q.Plan.Directory
	if err := os.Rename(directory, directory+".original"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if reply := owner.Step(q); !reply.Retryable {
		t.Fatalf("unavailable original was not retained: %+v", reply)
	}
	seeding := q
	seeding.Op, seeding.CallID, seeding.Action, seeding.Plan, seeding.User, seeding.SeedPath = "mutate", "seed", "seed", nil, "clara", seed
	if reply := owner.Step(seeding); !reply.Retryable || reply.Plan != nil {
		t.Fatalf("queued seed did not yield during earlier recovery: %+v", reply)
	}
	healthy := q
	healthy.Op, healthy.Plan, healthy.CallID, healthy.User = "mutate", nil, "healthy", "other"
	completeIdentityStep(t, owner, healthy)
	if err := os.Rename(directory, directory+".foreign"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory+".original", directory); err != nil {
		t.Fatal(err)
	}
	q.Recovering = true
	if reply := owner.Step(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	completeIdentityStep(t, owner, seeding)
	seeding.Op, seeding.Target = "read", "soul"
	if reply := Run(seeding); reply.Result.(*Revision).Content != "seed soul" {
		t.Fatalf("queued seed did not finish: %+v", reply)
	}
	if len(owner.calls) != 0 || len(owner.writes) != 0 {
		t.Fatal("recovered writes retained queue entries")
	}
}

func TestCombinedEditorContinuationRecoversPartialPublicationWithoutRepeatingRevisions(t *testing.T) {
	q := Request{UsersRoot: filepath.Join(t.TempDir(), "users"), User: "user-1", DefaultUser: "user-1"}
	plans := []*Plan{}
	for _, target := range []string{"soul", "user"} {
		preparation := q
		preparation.Op, preparation.Action, preparation.Target = "prepare", "save", target
		preparation.Content, preparation.Expected = target, "0"
		reply := Run(preparation)
		if reply.Error != "" {
			t.Fatal(reply.Error)
		}
		plans = append(plans, reply.Result.(*Plan))
	}
	// The first half was published before the original application disappeared.
	publication := q
	publication.Op, publication.Plan = "publish", plans[0]
	if reply := Run(publication); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	q.Op, q.CallID, q.Plans, q.Recovering = "publish", "editor", plans, true
	owner := &Owner{}
	if reply := owner.Retain(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	if reply := owner.Step(q); reply.Error != "" || len(reply.Result.([]any)) != 2 {
		t.Fatalf("combined save did not resume: %+v", reply)
	}
	newer := Request{UsersRoot: q.UsersRoot, User: "user-1", DefaultUser: "user-1", CallID: "newer", Op: "mutate", Action: "save", Target: "user", Expected: "1", Content: "newer"}
	completeIdentityStep(t, owner, newer)
	// A lost completion acknowledgement cannot replay either half over that edit.
	if reply := (&Owner{}).Step(q); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	for target, count := range map[string]int{"soul": 1, "user": 2} {
		read := q
		read.Op, read.Target = "list", target
		reply := Run(read)
		if reply.Error != "" || len(reply.Result.([]*Revision)) != count {
			t.Fatalf("%s revisions changed: %+v", target, reply)
		}
	}
}
