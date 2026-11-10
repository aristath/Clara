package domains

import (
	"context"

	process "github.com/aristath/go-process-runtime"
	j "github.com/aristath/go-storage/jsonvalue"
)

func physicalProcess(ctx context.Context, effect *j.Object) *j.Object {
	input := effect
	if effect.Get("kind") == "playbook-process" {
		input = objectValue(effect.Get("request"))
	}
	var request process.Request
	if err := decode(input, &request); err != nil {
		return physicalFailure(err)
	}
	controls := make(chan process.Control, 1)
	result := process.RunRequest(ctx, request, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
	return j.New("value", wireObject(result))
}
