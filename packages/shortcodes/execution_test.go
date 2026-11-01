package shortcodes

import (
	j "github.com/aristath/go-storage/jsonvalue"
	"os"
	"testing"
)

func TestExecutionPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/runtime.json")
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := j.Decode(data)
	if err != nil {
		t.Fatal(err)
	}
	for index, entry := range array(object(decoded).Get("fixtures")) {
		fixture := object(entry)
		plan := PlanAction(object(fixture.Get("invocation")), object(fixture.Get("run")), fixture.Get("requestIndex"), fixture.Get("generationAttempt"))
		call := plan
		completed := CompleteAction(plan, text(fixture.Get("status")), text(fixture.Get("result")), truth(object(call.Get("shortcode")).Get("continue_on_result")))
		actual := j.New("call", call, "continue", completed.Get("continue"), "continuationKey", completed.Get("continuationKey"))
		if !j.DeepEqual(actual, fixture.Get("expected")) {
			t.Fatalf("fixture %d: got %s expected %s", index, j.Encode(actual), j.Encode(fixture.Get("expected")))
		}
	}
}
