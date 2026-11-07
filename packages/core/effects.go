package core

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"

	j "github.com/aristath/go-storage/jsonvalue"
)

// Effects remain with the existing execution owner until its domain handoff.
// A new private connection prevents an ambiguous accepted command being retried.
var effectClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DisableCompression: true}, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}

// OpenLegacyEffect keeps streaming effects on the same authenticated private
// connection contract as JSON callbacks. The caller owns the returned body.
func OpenLegacyEffect(ctx context.Context, legacy *url.URL, credentialPath, action, userID string, args any) (*http.Response, error) {
	target := *legacy
	client := effectClient
	token := ""
	if legacy.Scheme == "unix" {
		client = &http.Client{Transport: socketTransport(legacy.Path)}
		target = url.URL{Scheme: "http", Host: "legacy"}
	} else {
		token = ServiceAuthToken(credentialPath)
		if token == "" {
			return nil, fmt.Errorf("Core service credential unavailable; repair service-auth.json")
		}
	}
	target.Path = "/_clara/effects"
	target.RawPath = ""
	target.RawQuery = ""
	safe, numbers := j.EncodeSpecialNumbers(j.New("action", action, "userId", userID, "args", args))
	if len(numbers) > 0 {
		safe.(*j.Object).Set("numbers", numbers)
	}
	request, err := http.NewRequestWithContext(ctx, "POST", target.String(), bytes.NewReader(j.Encode(safe)))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(ProxyTokenHeader, token)
	request.Header.Set(ProxyOwnerHeader, "1")
	return client.Do(request)
}

func CallLegacyEffect(ctx context.Context, legacy *url.URL, credentialPath, action, userID string, args any) (any, error) {
	response, err := OpenLegacyEffect(ctx, legacy, credentialPath, action, userID, args)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}
	value, err := j.Decode(data)
	if err != nil {
		return nil, err
	}
	reply, _ := value.(*j.Object)
	if response.StatusCode != 200 || reply == nil {
		return nil, fmt.Errorf("Legacy effect unavailable (%d)", response.StatusCode)
	}
	if reply.Has("error") {
		return nil, fmt.Errorf("%v", reply.Get("error"))
	}
	if numbers, ok := reply.Get("numbers").([]any); ok {
		if _, err := j.DecodeSpecialNumbers(reply, numbers); err != nil {
			return nil, err
		}
	}
	return reply.Get("value"), nil
}
