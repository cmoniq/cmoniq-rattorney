```bash
rattorney config set store.backend remote
rattorney config set store.remote_url <url of the service>
export RATTORNEY_API_TOKEN=<the token of the service>   # or store.api_token in config.json
```

The environment wins over the file.
