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

const ProxyTokenHeader = "X-Clara-Proxy-Token"

// Effects remain with the existing retained execution owner.
// A new private connection prevents an ambiguous accepted command being retried.
var effectClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DisableCompression: true}, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}

// OpenOwnerEffect keeps streaming effects on the same authenticated private
// connection contract as JSON callbacks. The caller owns the returned body.
func OpenOwnerEffect(ctx context.Context, owner *url.URL, credentialPath, action, userID string, args any) (*http.Response, error) {
	return openOwnerJSON(ctx, owner, credentialPath, "/_clara/effects", j.New("action", action, "userId", userID, "args", args))
}

func openOwnerJSON(ctx context.Context, owner *url.URL, credentialPath, path string, value *j.Object) (*http.Response, error) {
	target := *owner
	client := effectClient
	token := ""
	if owner.Scheme == "unix" {
		client = &http.Client{Transport: socketTransport(owner.Path)}
		target = url.URL{Scheme: "http", Host: "owner"}
	} else {
		token = ServiceAuthToken(credentialPath)
		if token == "" {
			return nil, fmt.Errorf("Core service credential unavailable; repair service-auth.json")
		}
	}
	target.Path = path
	target.RawPath = ""
	target.RawQuery = ""
	safe, numbers := j.EncodeSpecialNumbers(value)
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

func CallOwnerEffect(ctx context.Context, owner *url.URL, credentialPath, action, userID string, args any) (any, error) {
	response, err := OpenOwnerEffect(ctx, owner, credentialPath, action, userID, args)
	return ownerJSONReply(response, err)
}

func callOwnerDomain(ctx context.Context, owner *url.URL, input *j.Object) (*j.Object, error) {
	response, err := openOwnerJSON(ctx, owner, "", "/_clara/domains", input)
	value, err := ownerJSONReply(response, err)
	if err != nil {
		return nil, err
	}
	reply, ok := value.(*j.Object)
	if !ok {
		return nil, fmt.Errorf("Native domain observation is unavailable")
	}
	return reply, nil
}

func ownerJSONReply(response *http.Response, err error) (any, error) {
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
		return nil, fmt.Errorf("Native owner effect unavailable (%d)", response.StatusCode)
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
