# Future considerations

- [ ] Evaluate embedding-based search across previous conversations. This is
      deferred and outside the current Go conversation-engine work. Previous-chat
      search remains lexical; embeddings may continue to serve the currently active
      conversation. Any future proposal must preserve exactly one file per chat,
      without companion files or additional persistent chat artifacts. Measure
      preparation cost and search latency on a representative large archive before
      deciding whether to implement it.
