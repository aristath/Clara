package domains

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	media "github.com/aristath/go-media"
	j "github.com/aristath/go-storage/jsonvalue"
)

func deletionReferences(deletion *media.Deletion, text string) bool {
	for _, id := range deletion.Assets {
		if strings.Contains(text, id) {
			return true
		}
	}
	for _, backend := range deletion.Backends {
		if strings.Contains(text, backend.ID) {
			return true
		}
	}
	return false
}

// The existing deletion intent owns retries, including after disconnection or
// replacement. Cancel through each work owner's normal path and keep observing
// until its retained inputs no longer describe unfinished work.
func (x *executionRuntime) cancelMediaWork(ctx context.Context, deletion *media.Deletion) error {
	for {
		refs, err := x.handler.currentMediaReferences(ctx)
		if err != nil {
			return err
		}
		matched := []*j.Object{}
		seenPlaybooks := map[string]bool{}
		for _, value := range values(objectValue(refs).Get("work")) {
			work := objectValue(value)
			if !deletionReferences(deletion, stringValue(work.Get("references"))) {
				continue
			}
			if work.Get("kind") == "playbook" {
				// The queue item and canonical run can reference the same work.
				// One cancellation must own its publication and acknowledgement.
				record := objectValue(work.Get("record"))
				key := string(j.Encode([]any{work.Get("user"), record.Get("playbookId"), record.Get("id"), stringValue(record.Get("stepId"))}))
				if seenPlaybooks[key] {
					continue
				}
				seenPlaybooks[key] = true
			}
			matched = append(matched, work)
		}
		if len(matched) == 0 {
			return nil
		}
		settled := make(chan error, len(matched))
		for _, work := range matched {
			go func() { settled <- x.cancelMediaReference(ctx, deletion, work) }()
		}
		var failures []error
		for range matched {
			if err := <-settled; err != nil {
				failures = append(failures, err)
			}
		}
		if err := errors.Join(failures...); err != nil {
			return fmt.Errorf("Cannot cancel work using media %s: %w", deletion.ID, err)
		}
		if err := executionPause(ctx, 250*time.Millisecond, nil); err != nil {
			return err
		}
	}
}

func (x *executionRuntime) cancelMediaReference(ctx context.Context, deletion *media.Deletion, work *j.Object) error {
	h := x.handler
	user := stringValue(work.Get("user"))
	if valid, err := h.userID(user); err != nil || user == "" || valid != user {
		return media.ErrInUse
	}
	record := objectValue(work.Get("record"))
	switch work.Get("kind") {
	case "job":
		id := stringValue(record.Get("id"))
		if id == "" {
			return media.ErrInUse
		}
		return h.cancelConversationJobs(ctx, user, []any{id})
	case "tool":
		fields := objectValue(record.Get("context"))
		id := stringValue(record.Get("publicationJobId"))
		if id == "" {
			id = stringValue(fields.Get("publicationJobId"))
		}
		if id == "" {
			id = stringValue(fields.Get("parentJobId"))
		}
		if id != "" {
			return h.cancelConversationJobs(ctx, user, []any{id})
		}
		id = stringValue(record.Get("callId"))
		if id == "" {
			return media.ErrInUse
		}
		profile, err := x.profile(user)
		if err != nil {
			return err
		}
		job := j.New("id", id, "callId", id, "direct", true, "name", objectValue(record.Get("toolInvocation")).Get("name"), "args", record.Get("args"), "owner", j.New("userId", user))
		_, err = profile.CancelDirect(ctx, id, context.Canceled, func(call context.Context) (any, error) {
			cancelled, stop := context.WithCancel(call)
			stop()
			return x.invokeToolReply(cancelled, job, false)
		})
		return err
	case "playbook":
		id, book := stringValue(record.Get("id")), stringValue(record.Get("playbookId"))
		if id == "" || book == "" {
			return media.ErrInUse
		}
		callID := "media-delete:" + deletion.ID + ":playbook:" + id
		request := j.New("playbookId", book, "runId", id)
		if step := stringValue(record.Get("stepId")); step != "" {
			request.Set("stepId", step)
			callID += ":step:" + step
		}
		reply := h.playbookApplication(ctx, j.New("domain", "playbook-application", "command", "cancel", "user", user,
			"callId", callID, "executionHost", x.node, "request", request))
		if reply.Get("error") != nil {
			return fmt.Errorf("%v", reply.Get("error"))
		}
		return nil
	}
	return media.ErrInUse
}
