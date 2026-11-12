package domains

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	j "github.com/aristath/go-storage/jsonvalue"
)

func physicalArticle(ctx context.Context, effect *j.Object) *j.Object {
	if err := ctx.Err(); err != nil {
		return physicalFailure(err)
	}
	// The predecessor's fetch retained an already dispatched read when its
	// observer cancelled. Keep its original response in the physical receipt.
	request, err := http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodPost,
		strings.TrimSuffix(stringValue(effect.Get("baseURL")), "/")+"/v1/articles/read", bytes.NewReader(j.Encode(effect.Get("body"))))
	if err != nil {
		return physicalFailure(err)
	}
	if request.URL.User != nil {
		return physicalFailure(errors.New("URL summarizer request cannot contain URL credentials"))
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return physicalFailure(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	var body any = string(data)
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		if err == nil {
			body, err = j.Decode(data)
		}
		if err != nil {
			return physicalFailure(fmt.Errorf("Invalid URL summarizer JSON: %w", err))
		}
	} else if err != nil {
		body = ""
	}
	return j.New("value", j.New("status", response.StatusCode, "body", body))
}
