package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	process "github.com/aristath/go-process-runtime"
)

func main() {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if err := process.Child(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(127)
		}
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	var err error
	if len(os.Args) == 4 && (os.Args[1] == "--cleanup" || os.Args[1] == "--cleanup-descendants") {
		pid, _ := strconv.Atoi(os.Args[2])
		cleanup := process.Cleanup
		if os.Args[1] == "--cleanup-descendants" {
			cleanup = process.CleanupDescendants
		}
		err = cleanup(pid, os.Args[3])
	} else {
		err = process.Serve(ctx, os.Stdin, os.Stdout)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
