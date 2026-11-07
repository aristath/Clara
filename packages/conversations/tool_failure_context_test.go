package conversations

import (
	"math"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestFailureContextReconcilesLostClaimReplies(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	jobTestValue(t, root, "finish", job.Get("id"), "failed", New("ok", false, "text", "Accepted failure α😀"))
	available := arr(jobTestValue(t, root, "failures", "chat"))
	if len(available) != 1 {
		t.Fatalf("Expected one failure, got %s", Encode(available))
	}
	ids := []any{obj(available[0]).Get("id")}
	q := toolResultFrame(root, "failure-context").Merge(New("runId", "resume", "ids", ids))
	first := obj(jobTestValue(t, root, "toolContext", q))
	if !j.DeepEqual(first.Get("ids"), ids) || !strings.Contains(str(obj(arr(first.Get("messages"))[0]).Get("content")), "Accepted failure α😀") {
		t.Fatalf("Missing accepted outcome: %s", Encode(first))
	}
	retried := jobTestValue(t, root, "toolContext", q.Copy().Merge(New("recovering", true)))
	if !j.DeepEqual(first, retried) {
		t.Fatal("A lost reply discarded or changed the claimed context")
	}
	// Another consumer cannot claim the accepted event while this run owns it.
	other := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("runId", "other"))))
	if len(arr(other.Get("ids"))) != 0 {
		t.Fatal("Two runs consumed one event")
	}
	jobTestValue(t, root, "ackFailures", ids, "resume")
	acked := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("recovering", true))))
	if len(arr(acked.Get("ids"))) != 0 {
		t.Fatal("Acknowledged context was revived")
	}
}

func TestFailureContextPreservesSessionAndBudget(t *testing.T) {
	root := jobTestRoot(t)
	job := obj(jobTestValue(t, root, "create", jobTestInput()))
	jobTestValue(t, root, "finish", job.Get("id"), "unknown", New("ok", false, "text", strings.Repeat("α😀", 1000)))
	q := toolResultFrame(root, "failure-context").Merge(New("runId", "resume", "budget", 512))
	foreign := obj(jobTestValue(t, root, "toolContext", q.Copy().Merge(New("sessionId", "other"))))
	if len(arr(foreign.Get("ids"))) != 0 {
		t.Fatal("Failure context crossed sessions")
	}
	value := obj(jobTestValue(t, root, "toolContext", q))
	content := str(obj(arr(value.Get("messages"))[0]).Get("content"))
	prefix := "Background work has finished. Its outputs belong to the conversation and media library. Continue from the saved outputs.\n"
	if !strings.HasPrefix(content, prefix) || len(j.CodeUnits(strings.TrimPrefix(content, prefix))) > 256 {
		t.Fatal("Failure context changed its predecessor UTF-16 budget")
	}
}

func TestFailureContextPreservesUnboundedAndNaNBudgets(t *testing.T) {
	for _, budget := range []float64{math.Inf(1), math.NaN()} {
		t.Run(j.String(budget), func(t *testing.T) {
			root := jobTestRoot(t)
			job := obj(jobTestValue(t, root, "create", jobTestInput()))
			jobTestValue(t, root, "finish", job.Get("id"), "failed", New("ok", false, "text", strings.Repeat("Exact α😀", 100)))
			q := toolResultFrame(root, "failure-context").Merge(New("runId", "resume", "budget", budget))
			value := obj(jobTestValue(t, root, "toolContext", q))
			content := str(obj(arr(value.Get("messages"))[0]).Get("content"))
			tail := strings.SplitN(content, "\n", 2)[1]
			if math.IsNaN(budget) && tail != "" || math.IsInf(budget, 1) && (!strings.HasPrefix(tail, "[") || !strings.HasSuffix(tail, "]")) {
				t.Fatal("Failure context changed predecessor slice semantics")
			}
		})
	}
}
