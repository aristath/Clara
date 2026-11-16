package domains

import (
	"context"
	"strings"
	"testing"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Tests use the actual retained native owner and Go worker executable. Only
// transport is local; permissions, callbacks and canonical publication remain
// with the application under test.
func nativeTestJavascriptWorkers(t *testing.T) func(context.Context, string, *j.Object) (*j.Object, bool, error) {
	t.Helper()
	lifetime, cancel := context.WithCancel(t.Context())
	calls := newPhysicalCalls(lifetime, func(ctx context.Context, input *j.Object, call *physicalCall) *j.Object {
		return physicalJavascript(ctx, objectValue(input.Get("effect")), call)
	})
	t.Cleanup(func() {
		cancel()
		calls.running.Wait()
	})
	return func(_ context.Context, user string, request *j.Object) (*j.Object, bool, error) {
		if !strings.HasSuffix(stringValue(request.Get("id")), ":playbook-javascript") {
			return nil, false, nil
		}
		reply, err := calls.request(user, request)
		if err == nil {
			reply.Set("host", request.Get("host"))
		}
		return reply, true, err
	}
}
