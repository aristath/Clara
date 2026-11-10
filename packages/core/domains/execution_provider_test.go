package domains

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionProviderDoesNotReplayAnUncertainApplicationLeaf(t *testing.T) {
	for _, malformed := range []bool{false, true} {
		t.Run(map[bool]string{false: "lost-response", true: "missing-outcome"}[malformed], func(t *testing.T) {
			calls := 0
			provider := NewExecutionProvider(t.TempDir(), func(_ context.Context, action, user string, input any) (any, error) {
				calls++
				q := objectValue(input)
				if action != "physicalLeaf" || user != "user-1" || !strings.HasSuffix(stringValue(q.Get("physicalId")), ":original") {
					t.Error("leaf acquired another provider or lost its identity", action, user, string(j.Encode(q)))
				}
				if malformed {
					return nil, nil
				}
				return nil, errors.New("controlled response loss after acceptance")
			})
			t.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				if err := provider.Close(ctx); err != nil {
					t.Error(err)
				}
			})
			input := physicalTestInput("display-request")
			start := j.New("command", "start", "id", "original", "input", input)
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", start); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(5 * time.Second)
			var reply *j.Object
			for {
				value, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "status", "id", "original"))
				if err != nil {
					t.Fatal(err)
				}
				reply = objectValue(value)
				if reply.Get("status") == "done" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("finite leaf did not settle")
				}
				time.Sleep(time.Millisecond)
			}
			if objectValue(reply.Get("failure")).Get("outcomeUnknown") != true {
				t.Fatal("uncertain external work became safe to repeat", string(j.Encode(reply)))
			}
			again, err := provider.Call(t.Context(), "jobProvider", "user-1", start)
			if err != nil || !j.DeepEqual(reply, again) || calls != 1 {
				t.Fatal("observing the uncertain outcome repeated an application action", err, calls)
			}
			if _, err := provider.Call(t.Context(), "jobProvider", "user-1", j.New("command", "ack", "id", "original", "receipt", reply.Get("receipt"))); err != nil {
				t.Fatal(err)
			}
		})
	}
}
