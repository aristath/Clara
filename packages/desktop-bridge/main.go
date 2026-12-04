package main

import (
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:3771", "loopback listen address")
	configPath := flag.String("config", "", "desktop.json path (default ~/.clara/shared/desktop.json)")
	token := flag.String("token", "", "bearer token required from the Clara proxy")
	flag.Parse()
	if *token == "" {
		log.Fatal("Provide the proxy token with -token.")
	}
	if *configPath == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			log.Fatal(err)
		}
		*configPath = filepath.Join(home, ".clara", "shared", "desktop.json")
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil {
		log.Fatal(err)
	}
	if address := net.ParseIP(host); address == nil || !address.IsLoopback() {
		log.Fatal("The desktop bridge must listen on the loopback network only.")
	}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("Clara desktop bridge on %s", *listen)
	log.Fatal(http.Serve(listener, desktopHandler(*configPath, *token)))
}
