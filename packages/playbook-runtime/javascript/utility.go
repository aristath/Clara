package javascript

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	process "github.com/aristath/go-process-runtime"
)

// ProcessUtility runs standalone JavaScript before its host opens application storage.
func ProcessUtility() (bool, error) {
	if len(os.Args) == 2 && os.Args[1] == "--javascript-playbook" {
		return true, playbookWorker(os.Stdin, os.Stdout)
	}
	if len(os.Args) > 1 && os.Args[1] == "--javascript-module" {
		if len(os.Args) < 3 {
			return true, errors.New("JavaScript helper requires a script filename")
		}
		cwd, err := os.Getwd()
		if err != nil {
			return true, err
		}
		env := map[string]string{}
		for _, entry := range os.Environ() {
			if key, value, ok := strings.Cut(entry, "="); ok {
				env[key] = value
			}
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		err = Run(ctx, Options{Filename: os.Args[2], Args: os.Args[3:], CWD: cwd, Env: env, Module: true,
			Output: func(stream, text string) {
				target := os.Stdout
				if stream == "stderr" {
					target = os.Stderr
				}
				fmt.Fprint(target, text)
			},
			Spawn: utilitySpawn})
		stop()
		code := 0
		if err != nil {
			var exit *ExitError
			if errors.As(err, &exit) {
				code = exit.Code
			} else {
				code = 1
				var script *ScriptError
				if errors.As(err, &script) && script.Stack != "" {
					fmt.Fprintln(os.Stderr, script.Stack)
				} else {
					fmt.Fprintln(os.Stderr, err)
				}
			}
		}
		os.Exit(code)
		return true, nil
	}
	return false, nil
}

// Physical descendants share the process package's admission and cancellation.
func utilitySpawn(ctx context.Context, command process.Command) (process.Output, error) {
	controls := make(chan process.Control, 1)
	return process.Run(ctx, command, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
}
