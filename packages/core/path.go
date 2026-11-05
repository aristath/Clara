package core

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

type originalURLKey struct{}

var uriEscapes = regexp.MustCompile(`(?:%[0-9a-fA-F]{2})+`)

// Node's URL parser removes dot segments before Hono decodes URI characters.
// Reserved separators stay escaped; in particular %2F is not a route separator.
// Keep the original URL for legacy forwarding so path/query bytes are preserved.
func applicationPath(raw string) string {
	segments := strings.Split(strings.ReplaceAll(raw, `\`, "/"), "/")
	stack := []string{}
	for i, segment := range segments[1:] {
		dot := strings.ReplaceAll(strings.ToLower(segment), "%2e", ".")
		switch dot {
		case ".":
			if i == len(segments)-2 {
				stack = append(stack, "")
			}
		case "..":
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			if i == len(segments)-2 {
				stack = append(stack, "")
			}
		default:
			stack = append(stack, segment)
		}
	}
	path := strings.ReplaceAll("/"+strings.Join(stack, "/"), "%25", "%2525")
	return uriEscapes.ReplaceAllStringFunc(path, func(chunk string) string {
		decoded, err := url.PathUnescape(chunk)
		if err != nil || !utf8.ValidString(decoded) {
			return chunk
		}
		var result strings.Builder
		for i := 0; i < len(chunk); i += 3 {
			n, _ := strconv.ParseUint(chunk[i+1:i+3], 16, 8)
			if strings.ContainsRune(";,/?:@&=+$#", rune(n)) {
				result.WriteString(chunk[i : i+3])
			} else {
				result.WriteByte(byte(n))
			}
		}
		return result.String()
	})
}
func applicationRequest(r *http.Request) *http.Request {
	path := applicationPath(r.URL.EscapedPath())
	if path == r.URL.Path {
		return r
	}
	original := *r.URL
	r = r.Clone(context.WithValue(r.Context(), originalURLKey{}, &original))
	r.URL.Path = path
	r.URL.RawPath = ""
	return r
}
func originalURL(r *http.Request) *url.URL {
	if original, ok := r.Context().Value(originalURLKey{}).(*url.URL); ok {
		return original
	}
	return r.URL
}
