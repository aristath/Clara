package playbooks

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestExecutionControlPausesAdmissionWithoutResettingTheBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		control := NewExecutionControl(context.Background(), 1.9)
		defer control.Clear()
		time.Sleep(2 * time.Second)
		if control.Context.Err() != nil {
			t.Fatal("timeout started before execution")
		}
		control.Start()
		time.Sleep(600 * time.Millisecond)
		control.Pause()
		time.Sleep(3 * time.Second)
		if control.Context.Err() != nil {
			t.Fatal("agent admission consumed execution time")
		}
		control.Start()
		time.Sleep(399 * time.Millisecond)
		if control.Context.Err() != nil {
			t.Fatal("remaining execution budget was shortened")
		}
		time.Sleep(time.Millisecond)
		synctest.Wait()
		var timeout *StepTimeoutError
		if !errors.As(context.Cause(control.Context), &timeout) || timeout.Error() != "Step timed out after 1s" {
			t.Fatal("resuming reset the budget or changed its error", context.Cause(control.Context))
		}
	})
}

func TestExecutionControlPreservesCancellationAndDoesNotCancelOnClear(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		parent, cancel := context.WithCancelCause(context.Background())
		defer cancel(nil)
		active := NewExecutionControl(parent, 2)
		defer active.Clear()
		cleared := NewExecutionControl(parent, 1)
		cleared.Start()
		cleared.Clear()
		reason := errors.New("original run cancelled")
		cancel(reason)
		synctest.Wait()
		if context.Cause(active.Context) != reason {
			t.Fatal("parent cancellation reason changed", context.Cause(active.Context))
		}
		time.Sleep(3 * time.Second)
		if cleared.Context.Err() != nil {
			t.Fatal("clearing a completed control aborted retained work")
		}
		alreadyCancelled := NewExecutionControl(parent, 1)
		defer alreadyCancelled.Clear()
		if context.Cause(alreadyCancelled.Context) != reason {
			t.Fatal("an already cancelled parent admitted execution")
		}
	})
}

func TestExecutionControlKeepsUnconfiguredTimeoutsOnTheParent(t *testing.T) {
	for _, timeout := range []float64{-1, 0, 0.9} {
		parent, cancel := context.WithCancelCause(context.Background())
		control := NewExecutionControl(parent, timeout)
		control.Start()
		control.Pause()
		control.Clear()
		if control.Context != parent {
			t.Fatal("disabled timeout introduced another cancellation authority")
		}
		reason := errors.New("parent ended")
		cancel(reason)
		if context.Cause(control.Context) != reason {
			t.Fatal("disabled timeout detached parent cancellation")
		}
	}
}

func TestExecutionControlRestoresActiveAndPausedBudgets(t *testing.T) {
	for _, paused := range []bool{false, true} {
		t.Run(map[bool]string{false: "active", true: "paused"}[paused], func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				original := NewExecutionControl(context.Background(), 1)
				if original.snapshot().Get("startedAt") != float64(0) {
					t.Fatal("unstarted control acquired a timestamp")
				}
				original.Start()
				time.Sleep(600 * time.Millisecond)
				if paused {
					original.Pause()
				}
				saved := original.snapshot()
				original.Clear()
				time.Sleep(300 * time.Millisecond)
				restored := NewExecutionControl(context.Background(), 1)
				defer restored.Clear()
				restored.restore(saved)
				remaining := 100 * time.Millisecond
				if paused {
					time.Sleep(3 * time.Second)
					if restored.Context.Err() != nil {
						t.Fatal("paused admission budget consumed host downtime")
					}
					restored.Start()
					remaining = 400 * time.Millisecond
				}
				time.Sleep(remaining - time.Millisecond)
				if restored.Context.Err() != nil {
					t.Fatal("restored budget expired early")
				}
				time.Sleep(time.Millisecond)
				synctest.Wait()
				if context.Cause(restored.Context) != restored.timeout {
					t.Fatal("restoring granted a fresh timeout", context.Cause(restored.Context))
				}
			})
		})
	}
}

func TestExecutionControlRestoresExpiredAndRetiredTimeoutsBeforeDispatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		original := NewExecutionControl(context.Background(), 1)
		original.Start()
		active := original.snapshot()
		time.Sleep(time.Second)
		synctest.Wait()
		original.Clear()
		retired := original.snapshot()
		for _, saved := range []*Object{active, retired} {
			restored := NewExecutionControl(context.Background(), 1)
			restored.restore(saved)
			if context.Cause(restored.Context) != restored.timeout {
				t.Fatal("expired control admitted execution before cancellation", saved, context.Cause(restored.Context))
			}
			restored.Clear()
		}
	})
}

func TestExecutionControlClockRollbackDoesNotIncreaseTheRemainingBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		control := NewExecutionControl(context.Background(), 1)
		defer control.Clear()
		control.restore(j.New("remainingMs", 400, "active", true, "startedAt", float64(time.Now().Add(time.Second).UnixNano())/float64(time.Millisecond)))
		time.Sleep(400 * time.Millisecond)
		synctest.Wait()
		if context.Cause(control.Context) != control.timeout {
			t.Fatal("clock rollback granted more than the saved remaining budget")
		}
	})
}
