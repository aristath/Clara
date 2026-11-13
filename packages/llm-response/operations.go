package response

import (
	"context"
	"fmt"
)

func Run(q *Object) (any, error) { return RunContext(context.Background(), q) }
func RunContext(ctx context.Context, q *Object) (any, error) {
	args := arr(q.Get("args"))
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	switch text(q.Get("op")) {
	case "isolated-request":
		return IsolatedRequest(obj(arg(0)))
	case "subconscious-response":
		return SubconsciousResponse(obj(arg(0)), obj(arg(1)), arg(2))
	case "subconscious-http-error":
		return SubconsciousHTTPError(arg(0), arg(1)), nil
	case "subconscious-request":
		return SubconsciousRequest(obj(arg(0))), nil
	case "model-connection":
		return ModelConnection(arg(0), arg(1), arg(2)), nil
	case "model-reasoning":
		return ModelReasoning(obj(arg(0))), nil
	case "model-capabilities":
		return ModelCapabilities(text(arg(0))), nil
	case "model-route":
		return ModelRoute(obj(arg(0)))
	case "model-temperature":
		return ModelTemperature(arg(0), arg(1)), nil
	case "subconscious-connection":
		return SubconsciousConnection(obj(arg(0))), nil
	case "build-model-request":
		return BuildModelRequest(obj(arg(0)), false, text(arg(1)))
	case "metadata-cancel":
		return nil, nil
	case "metadata-health", "metadata-context", "metadata-router-request":
		return Metadata(ctx, text(q.Get("op")), obj(arg(0)))
	case "normalize-request":
		return NormalizeRequest(obj(arg(0))), nil
	case "visible":
		return Visible(text(arg(0))), nil
	}
	return nil, fmt.Errorf("Unknown response operation %s", text(q.Get("op")))
}
