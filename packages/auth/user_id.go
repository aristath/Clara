package auth

import "fmt"

func SanitizeUserID(raw string) string {
	if id := cleanUser(raw); id != "" {
		return id
	}
	return "user"
}
func RequireUserID(raw, field string) (string, error) {
	if id := cleanUser(raw); id != "" {
		return id, nil
	}
	return "", fmt.Errorf("%s is required", field)
}
