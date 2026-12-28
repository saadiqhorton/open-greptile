# Secrets for a self-hosted worker

OpenGreptile reads its secrets from environment variables. Nothing is stored in
the image, and the worker never writes secrets back to `.env`.

## How the Compose run gets them

- **`.env` file.** `compose.live.yaml` loads `.env` through `env_file` with
  `required: false`. A missing file starts the worker paused instead of failing
  the project. `bin/start-opengreptile.sh` refuses to start without `.env`.
- **GitHub App private key.** It is a file secret, not an environment value.
  `compose.live.yaml` mounts the host file named by `GITHUB_PRIVATE_KEY_FILE`
  read-only at `/run/secrets/github_app_key`. The container's `node` user (uid
  1000) must be able to read it.
- **Setup page values.** Values saved from the Setup page go to
  `DATA_DIR/worker-settings.json` with mode 0600. An environment variable
  overrides a saved value, and the page then shows the field as locked.

## Production: inject from a secrets manager

A `.env` file on disk is fine for one host you control. For production, supply
the same variables from your secrets manager at runtime, and keep the file out
of version control and out of images:

1. Fetch the values from the manager when the host or job starts, for example
   with your cloud provider's CLI or the manager's agent.
2. Export them into the shell that runs Compose, or write a `.env` with mode
   0600 that exists only for the life of the deployment.
3. Mount the GitHub App key from the manager's file store at a host path, and
   point `GITHUB_PRIVATE_KEY_FILE` at it.
4. Start the worker with `bin/start-opengreptile.sh` or the Compose pair above.

Rotate a secret by changing it in the manager and restarting the worker. The
webhook secret must match the value in the GitHub App, and the worker token must
match the value stored in Convex.

Never pass secrets as build arguments, and never commit `.env` or the `.pem`
file.
