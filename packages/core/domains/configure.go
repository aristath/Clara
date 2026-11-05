package domains

import (
	"context"
	"errors"
	"path/filepath"
	"strings"

	storage "github.com/aristath/go-storage"
	j "github.com/aristath/go-storage/jsonvalue"
)

// Configure keeps explicit operator edits with the same settings owner as HTTP
// and tools. It does not start providers or background execution.
func (h *Handler) Configure(ctx context.Context, input *j.Object) *j.Object {
	if err := h.restoreObservations(ctx); err != nil {
		return j.New("error", err.Error())
	}
	if _, err := h.sourceRoot(nil); err != nil {
		return j.New("error", err.Error())
	}
	reply := h.settings.UpdateDevice(filepath.Join(h.root, "shared/settings.json"), func(value *j.Object) error {
		command := stringValue(input.Get("command"))
		name := "songya"
		if command == "calendar-sync" {
			data, err := storage.ReadFile(filepath.Join(h.appRoot, "data/calendar.json"))
			if err != nil {
				return err
			}
			config, err := j.Decode(data)
			if err != nil {
				return err
			}
			if config, ok := config.(*j.Object); ok {
				if sync, ok := config.Get("sync").(*j.Object); ok {
					name = stringValue(sync.Get("server"))
				} else {
					name = ""
				}
			} else {
				name = ""
			}
		} else if command != "songya" {
			return errors.New("Unknown configuration command")
		}
		servers, _ := value.Get("mcpServers").([]any)
		var server *j.Object
		for _, item := range servers {
			if item, ok := item.(*j.Object); ok && item.Get("name") == name {
				server = item
				break
			}
		}
		argument := stringValue(input.Get("argument"))
		if command == "songya" {
			if argument == "" && server != nil {
				args, _ := server.Get("args").([]any)
				for i, arg := range args {
					if arg == "--store" && i+1 < len(args) {
						argument = stringValue(args[i+1])
						break
					}
				}
			}
			if argument == "" {
				argument = filepath.Join(h.root, "memory")
			}
			if !filepath.IsAbs(argument) {
				argument = filepath.Join(stringValue(input.Get("cwd")), argument)
			}
			argument = filepath.Clean(argument)
			if server == nil {
				server = j.New()
				servers = append(servers, server)
			}
			server.Set("name", "songya")
			server.Set("transport", "stdio")
			server.Set("command", filepath.Join(h.appRoot, ".bin/songya-mcp"))
			server.Set("args", []any{"--store", argument})
		} else {
			if !filepath.IsAbs(argument) {
				return errors.New("Calendar sync requires an absolute path to the Evolution Python executable")
			}
			if server == nil || server.Get("transport") != "stdio" {
				return errors.New("Selected Evolution MCP server must use stdio")
			}
			script := filepath.Join(h.appRoot, "scripts/evolution-calendar-mcp.py")
			if filepath.Base(stringValue(server.Get("command"))) == "flatpak-spawn" {
				args, _ := server.Get("args").([]any)
				executable := -1
				for i, arg := range args {
					if !strings.HasPrefix(stringValue(arg), "--") {
						executable = i
						break
					}
				}
				if executable < 0 {
					return errors.New("Cannot locate the Evolution executable in flatpak-spawn arguments")
				}
				server.Set("args", append(append([]any{}, args[:executable]...), argument, script))
			} else {
				server.Set("command", argument)
				server.Set("args", []any{script})
			}
		}
		value.Set("mcpServers", servers)
		return nil
	})
	if err := h.rememberObservations(context.WithoutCancel(ctx)); err != nil {
		return j.New("error", err.Error())
	}
	return reply
}
