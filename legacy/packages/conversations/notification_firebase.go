package conversations

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	storage "github.com/aristath/go-storage"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
)

type firebaseSender struct {
	mu          sync.Mutex
	credentials string
	source      oauth2.TokenSource
	http        *http.Client
}

func firebaseConfig(path string) (*Object, error) {
	data, err := storage.ReadFile(path)
	if err != nil {
		return nil, err
	}
	value, err := Decode(data)
	if err != nil {
		return nil, err
	}
	config := obj(value)
	if config == nil {
		return nil, errors.New("Firebase configuration must be an object")
	}
	return config, nil
}

func firebaseReady(path string) bool {
	_, err := storage.Stat(path)
	return err == nil
}

func firebaseMessage(subscription *Object, messageID float64) *Object {
	id := strconv.FormatFloat(messageID, 'f', -1, 64)
	message := New("fid", subscription.Get("fid"), "data", New(
		"title", "Clara", "body", "You have a new notification in Clara.",
		"messageId", id, "id", subscription.Get("id"), "binding", subscription.Get("binding"),
		"url", "/app/chat?session=system_notifications", "tag", "clara-"+id,
	))
	if subscription.Get("platform") == "android" {
		message.Set("android", New("priority", "high", "ttl", "86400s"))
	} else {
		message.Set("webpush", New("headers", New("TTL", "86400", "Urgency", "high")))
	}
	return message
}

// Keep the provider's codes: the existing subscription owner decides their policy.
func firebaseError(status int, value any) string {
	raw := obj(value).Get("error")
	provider := obj(raw)
	code := str(raw)
	if code == "" {
		code = str(provider.Get("status"))
	}
	for _, detail := range arr(provider.Get("details")) {
		if obj(detail).Get("@type") == "type.googleapis.com/google.firebase.fcm.v1.FcmError" {
			code = str(obj(detail).Get("errorCode"))
			break
		}
	}
	mapping := map[string]string{
		"UNREGISTERED": "installation-id-not-registered", "NOT_FOUND": "installation-id-not-registered",
		"UNREGISTERED_FID": "installation-id-not-registered", "INVALID_ARGUMENT": "invalid-argument",
		"PERMISSION_DENIED": "mismatched-credential", "RESOURCE_EXHAUSTED": "message-rate-exceeded",
		"UNAUTHENTICATED": "third-party-auth-error", "APNS_AUTH_ERROR": "third-party-auth-error",
		"INTERNAL": "internal-error", "QUOTA_EXCEEDED": "message-rate-exceeded",
		"SENDER_ID_MISMATCH": "mismatched-credential", "THIRD_PARTY_AUTH_ERROR": "third-party-auth-error",
		"UNAVAILABLE": "server-unavailable", "UNSPECIFIED_ERROR": "unknown-error",
	}
	if code != "" || provider != nil {
		if mapped, ok := mapping[code]; ok {
			return "messaging/" + mapped
		}
		return "messaging/unknown-error"
	}
	switch status {
	case 400:
		return "messaging/invalid-argument"
	case 401, 403:
		return "messaging/authentication-error"
	case 500:
		return "messaging/internal-error"
	case 503:
		return "messaging/server-unavailable"
	}
	return "messaging/unknown-error"
}

func (f *firebaseSender) send(configPath, credentialPath string, subscription *Object, messageID float64) string {
	config, err := firebaseConfig(configPath)
	if err != nil {
		return "push-delivery-failed"
	}
	data, err := storage.ReadFile(credentialPath)
	if err != nil {
		return "push-delivery-failed"
	}
	account, err := Decode(data)
	if err != nil || obj(account) == nil {
		return "push-delivery-failed"
	}
	project := str(obj(config.Get("web")).Get("projectId"))
	if obj(account).Get("project_id") != project {
		return "push-delivery-failed"
	}
	f.mu.Lock()
	if f.http == nil {
		f.http = &http.Client{Timeout: 15 * time.Second}
	}
	if f.credentials != string(data) || f.source == nil {
		credentials, failure := google.JWTConfigFromJSON(Encode(New("type", "service_account", "client_email", obj(account).Get("client_email"), "private_key", obj(account).Get("private_key"), "token_uri", google.JWTTokenURL)), "https://www.googleapis.com/auth/firebase.messaging")
		if failure != nil {
			f.mu.Unlock()
			return "app/invalid-credential"
		}
		ctx := context.WithValue(context.Background(), oauth2.HTTPClient, f.http)
		f.source = credentials.TokenSource(ctx)
		f.credentials = string(data)
	}
	source, client := f.source, f.http
	f.mu.Unlock()
	token, err := source.Token()
	if err != nil {
		return "app/invalid-credential"
	}
	body := Encode(New("message", firebaseMessage(subscription, messageID)))
	for attempt := 0; ; attempt++ {
		request, err := http.NewRequest(http.MethodPost,
			"https://fcm.googleapis.com/v1/projects/"+url.PathEscape(project)+"/messages:send", bytes.NewReader(body))
		if err != nil {
			return "push-delivery-failed"
		}
		request.Header.Set("Authorization", "Bearer "+token.AccessToken)
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("access_token_auth", "true")
		response, err := client.Do(request)
		code, retry := firebaseNetworkFailure(err)
		delay := time.Duration(0)
		if attempt > 0 {
			delay = time.Second * time.Duration(1<<(attempt-1))
		}
		if err == nil {
			data, failure := io.ReadAll(response.Body)
			response.Body.Close()
			if failure != nil {
				code, retry = firebaseNetworkFailure(failure)
			} else {
				value, decodeError := Decode(data)
				jsonResponse := decodeError == nil
				if response.StatusCode >= 200 && response.StatusCode < 300 && jsonResponse && value != nil && !obj(value).Has("error") {
					return ""
				}
				if !jsonResponse {
					value = nil
				}
				code = firebaseError(response.StatusCode, value)
				retry = response.StatusCode == 503
				if header := response.Header.Get("Retry-After"); header != "" {
					if seconds, failure := strconv.Atoi(strings.TrimSpace(header)); failure == nil && seconds > 0 {
						if seconds > 60 {
							return code
						}
						delay = time.Duration(seconds) * time.Second
					} else if at, failure := http.ParseTime(header); failure == nil && time.Until(at) > 0 {
						delay = time.Until(at)
					}
				}
			}
		}
		if !retry || attempt >= 4 || delay > time.Minute {
			return code
		}
		time.Sleep(delay)
	}
}

func firebaseNetworkFailure(err error) (string, bool) {
	var network net.Error
	if errors.As(err, &network) && network.Timeout() {
		return "app/network-timeout", true
	}
	return "app/network-error", errors.Is(err, syscall.ECONNRESET) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF)
}
