package core

import (
	"encoding/json"
	"fmt"
	"math"
	"net"
	"net/url"
	"strconv"
	"strings"

	storage "github.com/aristath/go-storage"
)

type Config struct {
	Address string
	Legacy  *url.URL
}

// LoadConfig reads the existing application configuration without opening stores.
func LoadConfig(path string) (Config, error) {
	var input struct {
		Server struct {
			Hostname   string `json:"hostname"`
			Port       any    `json:"port"`
			LegacyPort any    `json:"legacyPort"`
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
	legacy, err := tcpPort(input.Server.LegacyPort)
	if err != nil || legacy == 0 || legacy == public {
		return Config{}, fmt.Errorf("server.legacyPort must be a separate private TCP port")
	}
	return Config{
		Address: net.JoinHostPort(input.Server.Hostname, strconv.Itoa(public)),
		Legacy:  &url.URL{Scheme: "http", Host: net.JoinHostPort("127.0.0.1", strconv.Itoa(legacy))},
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
func ServiceAuthToken(path string) string {
	data, err := storage.ReadFile(path)
	if err != nil {
		return ""
	}
	var value map[string]json.RawMessage
	var token string
	if json.Unmarshal(data, &value) != nil || json.Unmarshal(value["token"], &token) != nil {
		return ""
	}
	return strings.TrimSpace(token)
}
