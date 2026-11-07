package conversations

import (
	"context"
	"errors"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestJobHostPreservesAcceptedPartialOutputWhenTheCallbackAlsoFails(t *testing.T) {
	for _, unknown := range []bool{false, true} {
		t.Run(map[bool]string{false: "failed", true: "unknown"}[unknown], func(t *testing.T) {
			partial := New("ok", false, "text", "One frame saved; the next frame needs repair", "data", New("frames", []any{New("asset_id", "accepted-first-frame")}), "attachments", []any{New("assetId", "accepted-first-frame")})
			_, profile := executionFixture(t, JobEffects{Execute: func(context.Context, *Object) (any, error) {
				err := errors.New("Original second-frame failure")
				if unknown {
					return partial, &JobOutcomeUnknown{Err: err}
				}
				return partial, err
			}}, 1)
			job, err := profile.Dispatch(context.Background(), executionInput("partial"))
			if err != nil {
				t.Fatal(err)
			}
			want := partial.Copy()
			if unknown {
				want.Set("data", obj(partial.Get("data")).Copy().Merge(New("outcomeUnknown", true)))
			}
			if !j.DeepEqual(job.Get("result"), want) {
				t.Fatalf("Accepted partial output lost: %s", Encode(job))
			}
			stored, err := profile.call("getResult", job.Get("id"))
			if err != nil || !j.DeepEqual(stored, want) {
				t.Fatal("Canonical partial result changed", string(Encode(stored)), err)
			}
		})
	}
}
