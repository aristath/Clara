// Disposable native executor and finite library utilities for browser fixtures.
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/aristath/Clara/packages/core"
	j "github.com/aristath/go-storage/jsonvalue"
)

func object(v any) *j.Object { o, _ := v.(*j.Object); return o }

func main() {
	if handled, err := core.ProcessUtility(); handled {
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	socket := flag.String("socket", "", "disposable native fixture socket")
	library := flag.String("library", "", "disposable browser fixture library")
	leaves := flag.String("leaves", "", "disposable finite callback socket")
	root := flag.String("root", "", "single disposable native root")
	flag.Parse()
	var err error
	if *library != "" {
		err = runLibrary(*library, os.Stdin, os.Stdout)
	} else {
		err = runNativeFixture(*socket, *leaves, *root)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
