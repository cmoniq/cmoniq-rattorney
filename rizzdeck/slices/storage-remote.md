Shared work items (`tasks`, `incidents`, `memories`) live behind the HTTP service of the board
(`store.backend` is `remote`), authenticated with a bearer token rather than database credentials.
Session request contracts, commit approval tokens, and the commit ledger live in the local SQLite
database of this machine so commits and landings never wait on board reachability.
