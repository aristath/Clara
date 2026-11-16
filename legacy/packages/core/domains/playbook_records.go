package domains

import (
	"context"

	conversations "github.com/aristath/go-conversations"
	j "github.com/aristath/go-storage/jsonvalue"
)

// The runtime store still has one native worker owner during the M4 handoff.
// Its surviving data adapter uses the existing physical-call retainer: repeated
// observation cannot append an event twice after a lost publication reply.
// The execution host keeps id and receipt until its continuation is retained.
func (x *executionRuntime) playbookRecords(ctx context.Context, user, id string, operations ...any) (*j.Object, error) {
	job := j.New("id", "playbook-record:"+id, "direct", true, "owner", j.New("userId", user))
	return x.waitProvider(ctx, job, "tool-effect", j.New("operation", "tool-effect", "job", job,
		"effect", j.New("kind", "playbook-record", "operations", operations)))
}

func (x *executionRuntime) acknowledgePlaybookRecords(ctx context.Context, user, id string, receipt any) error {
	job := j.New("id", "playbook-record:"+id)
	reply, err := x.providerRequest(ctx, user, j.New("command", "ack", "id", x.providerID(job, "tool-effect"), "receipt", receipt))
	if err == nil && reply.Get("status") != "missing" {
		return conversations.JobStorageUnavailable("Playbook record acknowledgement remains pending")
	}
	return err
}
