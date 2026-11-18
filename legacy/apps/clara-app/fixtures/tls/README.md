# Disposable local TLS fixture

This public development certificate and its matching test-only private key serve localhost fixture traffic. They authorize no production service or user account. Only debug APKs trust this certificate; release APKs use normal platform TLS trust and do not bundle it. Never use these fixture keys for a real tunnel or server.
