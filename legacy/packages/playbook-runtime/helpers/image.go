package helpers

import (
	"context"
	"errors"
	"fmt"
)

// Only normalize the tool's explicit inputs. The image service owns defaults,
// catalog selection, geometry, adapters and the actual execution request.
func (h helper) image(ctx context.Context) (any, error) {
	operation := envDefault(h.Env, "operation", "generate")
	name := "generate_image"
	if operation == "edit" {
		name = "edit_image"
	} else if operation != "generate" {
		return nil, errors.New("Unknown image operation")
	}
	value, err := read(h.definition("tools.json"))
	if err != nil {
		return nil, err
	}
	function := object(object(object(value).Get(name)).Get("function"))
	parameters := object(function.Get("parameters"))
	args, err := inputArguments(object(parameters.Get("properties")), h.Env, false)
	if err != nil {
		return nil, err
	}
	for _, key := range array(parameters.Get("required")) {
		if !nonempty(args.Get(text(key))) {
			return nil, fmt.Errorf("%s is required", text(key))
		}
	}
	if operation == "edit" {
		args.Set("prompt", args.Get("instruction"))
	}
	args.Set("operation", operation)
	return args, nil
}
