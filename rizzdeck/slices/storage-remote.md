The records live behind the HTTP service of the board (`store.backend` is `remote`). The client holds
only a bearer token, never the credentials of the database, and every call waits for the service.
