package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/aristath/Clara/packages/core"
)

func main() {
	executable, err := os.Executable()
	if err != nil {
		fail(err)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		fail(err)
	}
	cwd, err := os.Getwd()
	if err != nil {
		fail(err)
	}
	if len(os.Args) < 2 {
		fail(fmt.Errorf("Usage: clara-configure songya [store] | calendar-sync /absolute/path/to/python"))
	}
	argument := ""
	if len(os.Args) > 2 {
		argument = os.Args[2]
	}
	if err := core.Configure(context.Background(), filepath.Join(home, ".clara"), filepath.Dir(filepath.Dir(executable)), os.Args[1], argument, cwd); err != nil {
		fail(err)
	}
	fmt.Println("Configuration saved. Restart Clara to load it.")
}
func fail(err error) { fmt.Fprintln(os.Stderr, err); os.Exit(1) }
