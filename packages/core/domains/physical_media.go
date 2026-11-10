package domains

import (
	"context"
	"net/http"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func physicalMediaDelete(ctx context.Context, effect *j.Object) *j.Object {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, stringValue(effect.Get("url")), nil)
	if err != nil {
		return physicalFailure(err)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		if cause := context.Cause(ctx); cause != nil {
			err = cause
		}
		return physicalFailure(err)
	}
	// The predecessor cancelled the unused body rather than waiting for it.
	_ = response.Body.Close()
	return j.New("value", j.New("status", response.StatusCode))
}
