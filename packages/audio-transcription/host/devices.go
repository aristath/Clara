package host

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	j "github.com/aristath/go-storage/jsonvalue"
)

const combinedOutputPrefix = "clara_outputs_"

var combinedOutputName = regexp.MustCompile(`^clara_outputs_[0-9a-f]{16}$`)

func moduleSink(row *j.Object) string {
	if row.Get("name") != "module-combine-sink" {
		return ""
	}
	for _, arg := range strings.Fields(text(row.Get("argument"))) {
		if strings.HasPrefix(arg, "sink_name=") {
			id := strings.TrimPrefix(arg, "sink_name=")
			if combinedOutputName.MatchString(id) {
				return id
			}
		}
	}
	return ""
}
func (r *Runtime) combinedModules(ctx context.Context) ([]*j.Object, error) {
	data, err := r.output(ctx, 5*time.Second, 1024*1024, "pactl", "--format=json", "list", "modules")
	if err != nil {
		return nil, err
	}
	value, err := decode(data)
	if err != nil {
		return nil, err
	}
	rows, ok := value.([]any)
	if !ok {
		return nil, fmt.Errorf("Invalid audio module response")
	}
	out := []*j.Object{}
	for _, value := range rows {
		row := object(value)
		if row != nil && moduleSink(row) != "" {
			out = append(out, row)
		}
	}
	return out, nil
}
func (r *Runtime) clearAbandonedRoutes(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	modules, err := r.combinedModules(ctx)
	if err != nil {
		return err
	}
	for _, module := range modules {
		if _, err = r.output(ctx, 5*time.Second, 1024*1024, "pactl", "unload-module", text(module.Get("index"))); err != nil {
			return err
		}
	}
	return nil
}

type unavailableDevice struct {
	message string
	cause   error
}

func (e *unavailableDevice) Error() string { return e.message }
func (e *unavailableDevice) Unwrap() error { return e.cause }

type Device struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	IsDefault bool   `json:"isDefault"`
	Available bool   `json:"available"`
	Muted     *bool  `json:"muted,omitempty"`
}

func available(row *j.Object) bool {
	for _, v := range array(row.Get("ports")) {
		port := object(v)
		if port != nil && port.Get("name") == row.Get("active_port") {
			return port.Get("availability") != "not available"
		}
	}
	return true
}

func (r *Runtime) devices(ctx context.Context, input bool) ([]Device, error) {
	kind, defaultName := "sinks", "get-default-sink"
	if input {
		kind, defaultName = "sources", "get-default-source"
	}
	data, err := r.output(ctx, 5*time.Second, 1024*1024, "pactl", "--format=json", "list", kind)
	if err != nil {
		return nil, err
	}
	name, err := r.output(ctx, 5*time.Second, 1024*1024, "pactl", defaultName)
	if err != nil {
		return nil, err
	}
	decoded, err := decode(data)
	if err != nil {
		return nil, err
	}
	rows, ok := decoded.([]any)
	if !ok {
		return nil, fmt.Errorf("Invalid audio device response")
	}
	devices := make([]Device, 0, len(rows))
	for _, value := range rows {
		row := object(value)
		if row == nil {
			continue
		}
		id := text(row.Get("name"))
		if id == "" {
			continue
		}
		if input {
			monitor := row.Get("monitor_of_sink")
			index, valid := number(monitor)
			if strings.HasSuffix(id, ".monitor") || (monitor != nil && (!valid || index != 4294967295)) {
				continue
			}
		} else if strings.HasPrefix(id, combinedOutputPrefix) {
			continue
		}
		label := text(row.Get("description"))
		if label == "" {
			label = id
		}
		device := Device{ID: id, Label: label, IsDefault: id == strings.TrimSpace(string(name)), Available: available(row)}
		if input {
			muted := truth(row.Get("mute"))
			device.Muted = &muted
		}
		devices = append(devices, device)
	}
	return devices, nil
}

func (r *Runtime) Inputs(ctx context.Context) ([]Device, error) {
	devices, err := r.devices(ctx, true)
	if err != nil {
		return nil, &unavailableDevice{"Clara's microphones are unavailable. Check the host audio service and pactl installation.", err}
	}
	return devices, nil
}
func (r *Runtime) Outputs(ctx context.Context, selected []string) (any, error) {
	devices, err := r.devices(ctx, false)
	if err != nil {
		return nil, &unavailableDevice{"Clara's audio outputs are unavailable. Check the host audio service and pactl installation.", err}
	}
	warning := ""
	for _, id := range selected {
		found := false
		for _, device := range devices {
			if device.ID == id && device.Available {
				found = true
				break
			}
		}
		if !found {
			warning = "Some selected speakers are disconnected or unavailable."
			break
		}
	}
	return struct {
		Outputs []Device `json:"outputs"`
		Warning string   `json:"warning"`
	}{devices, warning}, nil
}

type route struct {
	module string
	refs   int
}
type Lease struct {
	ID      string
	release func() error
	once    sync.Once
	err     error
}

func (l *Lease) Release() error {
	l.once.Do(func() {
		if l.release != nil {
			l.err = l.release()
		}
	})
	return l.err
}

func (r *Runtime) acquireOutput(ctx context.Context, selected []string, outputs []Device) (*Lease, error) {
	requested := append([]string(nil), selected...)
	if len(requested) == 0 {
		for _, device := range outputs {
			if device.IsDefault {
				requested = append(requested, device.ID)
			}
		}
	}
	ids := []string{}
	seen := map[string]bool{}
	for _, id := range requested {
		if seen[id] {
			continue
		}
		seen[id] = true
		found := false
		for _, device := range outputs {
			if device.ID == id && device.Available {
				found = true
				break
			}
		}
		if found {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, fmt.Errorf("The selected audio outputs are disconnected or unavailable. Choose another output in Settings.")
	}
	if len(ids) == 1 {
		return &Lease{ID: ids[0]}, nil
	}
	ordered := append([]string(nil), ids...)
	sort.Strings(ordered)
	digest := sha256.Sum256([]byte(strings.Join(ordered, "\n")))
	id := combinedOutputPrefix + hex.EncodeToString(digest[:])[:16]
	r.routesMu.Lock()
	entry := r.routes[id]
	if entry == nil {
		data, err := r.output(ctx, 5*time.Second, 1024*1024, "pactl", "load-module", "module-combine-sink", "sink_name="+id, "sinks="+strings.Join(ids, ","), "latency_compensate=true", "sink_properties=device.description=Clara_selected_speakers")
		if err != nil {
			// A lost reply or interrupted worker may have left this exact sink
			// alive. Adopt it under host ownership rather than load it twice.
			if modules, probeErr := r.combinedModules(ctx); probeErr == nil {
				for _, module := range modules {
					if moduleSink(module) == id {
						data = []byte(text(module.Get("index")))
						err = nil
						break
					}
				}
			}
			if err != nil {
				r.routesMu.Unlock()
				return nil, err
			}
		}
		entry = &route{module: strings.TrimSpace(string(data))}
		r.routes[id] = entry
	}
	entry.refs++
	r.routesMu.Unlock()
	return &Lease{ID: id, release: func() error {
		r.routesMu.Lock()
		defer r.routesMu.Unlock()
		entry := r.routes[id]
		if entry == nil {
			return nil
		}
		entry.refs--
		if entry.refs > 0 {
			return nil
		}
		_, err := r.output(context.WithoutCancel(r.ctx), 5*time.Second, 1024*1024, "pactl", "unload-module", entry.module)
		delete(r.routes, id)
		return err
	}}, nil
}
