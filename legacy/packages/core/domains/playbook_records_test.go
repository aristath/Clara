package domains

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestPlaybookRecordsRetainTheirIdentityAndReceiptAfterLostPublicationReply(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		starts, acks := 0, 0
		var retained *j.Object
		h := New(t.TempDir(), "", "user-1", func(_ context.Context, action, user string, args any) (any, error) {
			if action == "domainObservations" {
				return j.New("active", []any{}), nil
			}
			if action != "jobProvider" || user != "user-1" {
				return nil, errors.New("unexpected physical callback")
			}
			q := objectValue(args)
			switch q.Get("command") {
			case "start":
				starts++
				job := objectValue(objectValue(q.Get("input")).Get("job"))
				if job.Get("direct") != true || jobUser(job) != "user-1" {
					t.Fatal("record publication borrowed another job's ledger identity", string(j.Encode(job)))
				}
				retained = j.New("host", "record-test", "status", "done", "receipt", "accepted", "value", []any{nil})
				return nil, errors.New("reply lost after canonical event append")
			case "status":
			case "ack":
				if q.Get("receipt") == "accepted" {
					acks++
					retained = nil
				}
			default:
				return nil, errors.New("unexpected physical operation")
			}
			if retained != nil {
				return retained.Copy(), nil
			}
			return j.New("host", "record-test", "status", "missing"), nil
		})
		defer h.Close()
		x, err := h.executionOwner(t.Context(), j.New("executionHost", "record-test"))
		if err != nil {
			t.Fatal(err)
		}
		op := j.New("method", "recordExecutionEvent", "args", []any{"run", j.New("type", "done"), j.New(), nil, false, 2})
		first, err := x.playbookRecords(t.Context(), "user-1", "run:4", op)
		if err != nil || first.Get("receipt") != "accepted" || starts != 1 || acks != 0 {
			t.Fatalf("lost publication was repeated or retired: %v; starts=%d acks=%d; %s", err, starts, acks, j.Encode(first))
		}
		second, err := x.playbookRecords(t.Context(), "user-1", "run:4", op)
		if err != nil || !j.DeepEqual(first, second) || starts != 1 {
			t.Fatal("reobservation changed the accepted write", err, string(j.Encode(second)))
		}
		if err := x.acknowledgePlaybookRecords(t.Context(), "user-1", "run:4", "wrong"); err == nil || acks != 0 || retained == nil {
			t.Fatal("an unaccepted acknowledgement retired the publication", err, acks)
		}
		if err := x.acknowledgePlaybookRecords(t.Context(), "user-1", "run:4", first.Get("receipt")); err != nil || acks != 1 {
			t.Fatal("canonical continuation could not retire its data receipt", err, acks)
		}
	})
}
