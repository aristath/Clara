package mcpclient

import (
	"errors"
	"net/url"
	"strings"
)

type remoteFailure struct{ error }

func (e *remoteFailure) Unwrap() error { return e.error }

type callFailure struct {
	cause     error
	message   string
	uncertain bool
}

func (e *callFailure) Error() string { return e.message }
func (e *callFailure) Unwrap() error { return e.cause }
func diagnostic(c Config, message string) string {
	redact := func(value string) {
		if value != "" {
			message = strings.ReplaceAll(message, value, "[redacted]")
		}
	}
	redact(c.URL)
	if target, err := endpoint(c.URL); err == nil {
		redact(target)
	}
	if parsed, e := url.Parse(strings.TrimSpace(c.URL)); e == nil {
		if parsed.User != nil {
			redact(parsed.User.Username())
			password, _ := parsed.User.Password()
			redact(password)
		}
		for _, values := range parsed.Query() {
			for _, value := range values {
				redact(value)
				redact(url.QueryEscape(value))
			}
		}
	}
	for _, value := range c.Headers {
		redact(value)
	}
	for _, value := range c.Env {
		redact(value)
	}
	return message
}
func failedCall(c Config, err error) error {
	message := diagnostic(c, err.Error())
	var remote *remoteFailure
	uncertain := !errors.As(err, &remote)
	if uncertain {
		message = "MCP call outcome is unknown: " + message + ". The tool may have run; check its outcome before repeating it."
	}
	return &callFailure{cause: err, message: message, uncertain: uncertain}
}
