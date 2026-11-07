package domains

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

func TestNativeAgentEffectUsesCanonicalChildAndCoordinatorAdmission(t *testing.T) {
	h := New(t.TempDir(), t.TempDir(), "user-1", nil)
	t.Cleanup(h.Close)
	var calls atomic.Int32
	x := &executionRuntime{handler: h}
	x.host = conversations.NewJobHost(&h.conversations, conversations.JobEffects{
		Execute: func(ctx context.Context, job *j.Object) (any, error) {
			if job.Get("name") == "propose_identity_edit" {
				effect := j.New("prompt", "Literal review", "options", j.New("agent", "magi", "reasoningEffort", "configured"))
				operation := "parent-review-effect"
				first, err := x.agentEffect(ctx, job, effect, operation)
				if err != nil {
					return nil, err
				}
				second, err := x.agentEffect(ctx, job, effect, operation)
				if err == nil && !j.DeepEqual(first, second) {
					t.Error("replayed agent result changed", first, second)
				}
				return j.New("ok", true, "text", first), err
			}
			calls.Add(1)
			owner, args := objectValue(job.Get("owner")), objectValue(job.Get("args"))
			if job.Get("name") != "consult_magi" || args.Get("prompt") != "Literal review" || args.Get("reasoning_effort") != "configured" || owner.Get("profile") != "chat" || owner.Get("workspace") != h.root || owner.Get("parentIteration") != float64(3) || stringValue(owner.Get("parentJobId")) == "" {
				t.Error("native child lost its selected context", job)
			}
			return j.New("ok", true, "text", "Original review α🐾"), nil
		},
	}, j.New("workflows", []any{"consult_magi", "spawn_clara_agent"}), 1)
	h.execution = x
	profile, err := x.profile("user-1")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	job, err := profile.Dispatch(ctx, j.New("name", "propose_identity_edit", "callId", "parent", "args", j.New(), "owner", j.New("userId", "user-1", "runId", "parent-run", "profile", "chat", "workspace", h.root, "parentIteration", 3), "resources", []any{}, "dependencies", []any{}))
	if err != nil || objectValue(job.Get("result")).Get("text") != "Original review α🐾" || calls.Load() != 1 {
		t.Fatal("coordinator blocked or repeated its canonical child", job, err, calls.Load())
	}
	children, err := x.jobCall("user-1", "children", job.Get("id"))
	if err != nil || len(values(children)) != 1 || objectValue(objectValue(values(children)[0]).Get("owner")).Get("parentJobId") != job.Get("id") {
		t.Fatal("child used another ownership path", children, err)
	}
}
