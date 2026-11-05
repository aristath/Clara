package domains

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

func TestApplicationPredecessor(t *testing.T) {
	data, err := os.ReadFile("testdata/application-predecessor.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Requests []struct {
			Method, Path string
			Body         any
			Expected     struct {
				Status  int
				Body    any
				Effects [][]any
			}
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	appRoot, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	callbacks := []string{}
	h := New(root, appRoot, "user-1", func(_ context.Context, action, user string, args any) (any, error) {
		if action == "domainObservations" {
			return nil, nil
		}
		if user != "user-1" {
			t.Errorf("wrong callback profile %q", user)
		}
		callbacks = append(callbacks, action)
		if action == "validateBreathingPreset" && args.(*j.Object).Get("id") == "missing.wav" {
			return nil, errors.New("Preset not found")
		}
		if action == "settingsUserApplied" && args.(*j.Object).Get("force") != true {
			t.Error("changed preset did not force reconciliation")
		}
		return nil, nil
	})
	var normalize func(any) any
	normalize = func(value any) any {
		switch value := value.(type) {
		case string:
			return strings.ReplaceAll(value, root, "@ROOT@")
		case []any:
			for i := range value {
				value[i] = normalize(value[i])
			}
		case map[string]any:
			for key, item := range value {
				if key == "updatedAt" {
					switch at := item.(type) {
					case float64:
						if at <= 0 {
							t.Error("invalid identity timestamp", at)
						}
						value[key] = "@IDENTITY_TIME@"
					case string:
						if at != "@FILE_TIME@" {
							if _, err := time.Parse("2006-01-02T15:04:05.000Z", at); err != nil {
								t.Error(err)
							}
						}
						value[key] = "@FILE_TIME@"
					}
				} else {
					value[key] = normalize(item)
				}
			}
		}
		return value
	}
	for _, sample := range fixture.Requests {
		t.Run(sample.Method+" "+sample.Path, func(t *testing.T) {
			callbacks = []string{}
			var input []byte
			if sample.Body != nil {
				input, err = json.Marshal(sample.Body)
				if err != nil {
					t.Fatal(err)
				}
			}
			r := httptest.NewRequest(sample.Method, "http://fixture"+sample.Path, bytes.NewReader(input))
			response := httptest.NewRecorder()
			if !h.Serve(response, r, "user-1", false) {
				t.Fatal("route not owned")
			}
			var actual any
			if err := json.Unmarshal(response.Body.Bytes(), &actual); err != nil {
				t.Fatal(err, response.Body.String())
			}
			actual, expected := normalize(actual), normalize(sample.Expected.Body)
			if response.Code != sample.Expected.Status || !reflect.DeepEqual(actual, expected) {
				t.Errorf("status %d/%d\nactual %#v\nexpected %#v", response.Code, sample.Expected.Status, actual, expected)
			}
			wanted := []string{}
			if sample.Path == "/api/settings/user-preferences" && len(sample.Expected.Effects) > 0 {
				wanted = append(wanted, "validateBreathingPreset")
				if sample.Expected.Status == 200 {
					wanted = append(wanted, "settingsUserApplied")
				}
			}
			if sample.Path == "/api/settings/device" && sample.Expected.Status == 200 {
				wanted = append(wanted, "settingsDeviceApplied")
			}
			if !reflect.DeepEqual(callbacks, wanted) {
				t.Errorf("callbacks %v, expected %v", callbacks, wanted)
			}
		})
	}
}
