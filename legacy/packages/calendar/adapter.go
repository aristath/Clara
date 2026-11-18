package calendar

import (
	"context"

	j "github.com/aristath/go-storage/jsonvalue"
)

// EvaluateObject adapts a native owner's map request to calendar calculations.
// The owner supplies lock suspension and the evaluator. Configuration and request
// encoding complete before suspension, preserving the caller's snapshot boundary.
func EvaluateObject(ctx context.Context, input Object, configPath string, evaluate func(context.Context, Request, Config) (any, error), suspend func() func()) (Object, error) {
	config, err := LoadConfig(configPath)
	if err != nil {
		return nil, err
	}
	data, err := j.Marshal(input, false)
	if err != nil {
		return nil, err
	}
	if suspend != nil {
		resume := suspend()
		defer resume()
	}
	output, err := EvaluateJSON(ctx, data, config, evaluate)
	if err != nil {
		return nil, err
	}
	var result Object
	err = j.Unmarshal(output, &result)
	return result, err
}
