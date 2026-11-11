package domains

import (
	"context"
	"errors"
	"strings"

	mcp "github.com/aristath/go-mcp-client"
	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Reuse the existing MCP owner and wire contracts. Cancellation addresses the
// accepted native request; disconnecting a Core observer does not own its context.
func physicalMCPQuery(ctx context.Context, server *mcp.Server, fields *j.Object) (*j.Object, error) {
	// Only transport-established consumer identities are used in these lease
	// names. Reap abandoned callers through the existing pool, without another
	// lease registry or a parallel resource manager.
	for id := range server.Pool.State().Leases {
		if rest, owned := strings.CutPrefix(id, "consumer/"); owned {
			consumer, _, valid := strings.Cut(rest, "/")
			if valid && storage.WriterExited(consumer) {
				server.Pool.Release(id)
			}
		}
	}
	request := objectValue(j.Clone(fields))
	if stringValue(request.Get("requestId")) == "" {
		request.Set("requestId", uuid())
	}
	accepted := server.Accept(j.Encode(j.New("id", uuid(), "request", request)))
	var stop func() bool
	if request.Get("op") != "cancel" {
		stop = context.AfterFunc(ctx, func() {
			server.Accept(j.Encode(j.New("id", uuid(), "request", j.New("op", "cancel", "requestId", request.Get("requestId")))))()
		})
		defer stop()
	}
	value, err := j.Decode(accepted())
	if err != nil {
		return nil, err
	}
	reply := objectValue(objectValue(objectValue(value).Get("reply")).Get("value"))
	if reply == nil {
		return nil, errors.New("MCP owner observation is unavailable")
	}
	return reply, nil
}

func (p *ExecutionProvider) clientMCP(ctx context.Context, fields *j.Object) (*j.Object, error) {
	consumer, _ := ctx.Value(consumerKey{}).(string)
	if consumer == "" {
		return nil, errors.New("MCP consumer process identity is unavailable")
	}
	request := fields.Copy()
	prefix := "consumer/" + consumer + "/"
	for _, field := range []string{"id", "requestId"} {
		if value := stringValue(request.Get(field)); value != "" {
			request.Set(field, prefix+value)
		}
	}
	// A legacy service may release its own handles; it cannot shut down the
	// native pool or the selected generations retained by native playbooks.
	if request.Get("op") == "shutdown" || request.Get("op") == "state" {
		if request.Get("op") == "shutdown" {
			for id := range p.mcp.Pool.State().Leases {
				if strings.HasPrefix(id, prefix) {
					p.mcp.Pool.Release(id)
				}
			}
		}
		return j.New("value", nil, "state", wireObject(p.mcp.Pool.State())), nil
	}
	request.Del("state") // The retained owner already has the authoritative pool.
	return physicalMCPQuery(ctx, p.mcp, request)
}

func physicalMCPOutcome(reply *j.Object, err error) *j.Object {
	if err != nil {
		return physicalFailure(err)
	}
	if reply.Get("error") != nil {
		failure := j.New("message", reply.Get("error"), "storage", false, "outcomeUnknown", reply.Get("outcomeUnknown") == true)
		for _, field := range []string{"timeout", "reason"} {
			if reply.Has(field) {
				failure.Set(field, reply.Get(field))
			}
		}
		return j.New("failure", failure)
	}
	return j.New("value", reply.Get("value"))
}

func (p *ExecutionProvider) mcpEffect(ctx context.Context, effect, job *j.Object, call *physicalCall) *j.Object {
	switch effect.Get("kind") {
	case "mcp-call":
		selected := objectValue(effect.Get("selectedMcp"))
		key := effect.Get("callKey")
		if key == nil {
			key = j.String(objectValue(job.Get("owner")).Get("runId")) + ":" + j.String(job.Get("callId"))
		}
		return physicalMCPOutcome(physicalMCPQuery(ctx, p.mcp, j.New("op", "call", "generation", objectValue(selected.Get("handle")).Get("generation"),
			"name", selected.Get("rawToolName"), "args", effect.Get("args"), "callKey", key)))
	case "mcp-search":
		return physicalMCPOutcome(physicalMCPQuery(ctx, p.mcp, j.New("op", "search", "args", effect.Get("args"), "cause", effect.Get("cause"), "baseURL", effect.Get("baseURL"))))
	}
	selected := objectValue(effect.Get("selectedMcp"))
	id := uuid()
	request := j.New("op", "acquire", "id", id)
	if selected != nil {
		generation := objectValue(selected.Get("handle")).Get("generation")
		if !truthy(generation) {
			return physicalFailure(errors.New("Selected MCP connection is unavailable"))
		}
		request.Merge(j.New("op", "retain-generation", "generation", generation))
	} else {
		if p.effect == nil {
			return physicalFailure(errors.New("Application settings are unavailable"))
		}
		settings, err := p.effect(ctx, "executionSettings", call.user, nil)
		if err != nil {
			return physicalFailure(err)
		}
		request.Set("configs", objectValue(settings).Get("mcpServers"))
	}
	result := physicalMCPOutcome(physicalMCPQuery(ctx, p.mcp, request))
	if result.Has("failure") {
		return result
	}
	call.retain(func() error {
		reply, err := physicalMCPQuery(context.Background(), p.mcp, j.New("op", "release", "id", id))
		if err == nil && reply.Get("error") != nil {
			err = errors.New(stringValue(reply.Get("error")))
		}
		return err
	})
	if selected == nil {
		result = physicalMCPOutcome(physicalMCPQuery(ctx, p.mcp, j.New("op", "initial", "id", id)))
		if result.Has("failure") {
			return result
		}
		return j.New("value", j.New("handles", objectValue(result.Get("value")).Get("handles")))
	}
	for _, value := range values(objectValue(result.Get("value")).Get("handles")) {
		if objectValue(value).Get("name") == selected.Get("serverName") {
			if ctx.Err() != nil {
				return physicalFailure(context.Cause(ctx))
			}
			return j.New("value", value)
		}
	}
	result = physicalMCPOutcome(physicalMCPQuery(ctx, p.mcp, j.New("op", "ensure", "id", id, "name", selected.Get("serverName"), "wait", true)))
	if ctx.Err() != nil {
		return physicalFailure(context.Cause(ctx))
	}
	return result
}
