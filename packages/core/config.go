package core

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"strconv"
	"strings"

	auth "github.com/aristath/go-auth"
	storage "github.com/aristath/go-storage"
)

type Config struct {
	Address     string
	DefaultUser string
}

// LoadConfig reads the existing application configuration without opening stores.
func LoadConfig(path string) (Config, error) {
	var input struct {
		Server struct {
			Hostname    string `json:"hostname"`
			Port        any    `json:"port"`
			DefaultUser string `json:"defaultUserId"`
		} `json:"server"`
	}
	data, err := storage.ReadFile(path)
	if err != nil {
		return Config{}, err
	}
	if err = json.Unmarshal(data, &input); err != nil {
		return Config{}, err
	}
	public, err := tcpPort(input.Server.Port)
	if err != nil {
		return Config{}, fmt.Errorf("server.port must be a TCP port")
	}
	return Config{
		Address:     net.JoinHostPort(input.Server.Hostname, strconv.Itoa(public)),
		DefaultUser: auth.SanitizeUserID(input.Server.DefaultUser),
	}, nil
}

// JSON numbers and their quoted equivalents retain Node's integer-port meaning.
func tcpPort(value any) (int, error) {
	var number float64
	var err error
	switch input := value.(type) {
	case float64:
		number = input
	case string:
		number, err = strconv.ParseFloat(strings.TrimSpace(input), 64)
	default:
		return 0, fmt.Errorf("not a TCP port")
	}
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 || number > 65535 || math.Trunc(number) != number {
		return 0, fmt.Errorf("not a TCP port")
	}
	return int(number), nil
}

// ServiceAuthToken follows the existing supplied credential, including symlinks.
// Missing or damaged credentials disable local assertions, never bootstrap keys.
func ServiceAuthToken(path string) string { return auth.ServiceAuthToken(path) }
