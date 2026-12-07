# CarapaBrain CarapaBox stack

Copy this directory to `carapa-brain/` in your CarapaBox stacks directory
(`SANDBOX_STACKS_DIR`), next to the public `carapa-bot` stack. The Setup
skill's `quick-install.sh --with-brain` (in the carapa-board repository:
`.agent/skills/setup/scripts/quick-install.sh`) does this and the steps below.

1. Build and install the `carapa-bot` stack first, including at least one
   harness (`python3 harness.py install codex`). Brain mounts that stack's
   selected harness volume and its runtime image is the Brain base.
2. Build the Brain image: `./build.sh` in the carapa-brain repository
   (`carapa-brain:latest`; set `CARAPA_BRAIN_IMAGE` in `.env` for another tag),
   or pull the published `carapaai/carapa-brain:<version>` and set
   `CARAPA_BRAIN_IMAGE` to it.
3. `cp .env.example .env` and fill it in. Generate a token, keep it for Board,
   and store only its digest here:

   ```sh
   TOKEN=$(openssl rand -hex 32)
   printf %s "$TOKEN" | sha256sum   # → CARAPA_BRAIN_AUTH_TOKEN_SHA256
   ```

   Every host path (`AGENT_HOME`, `GROUP_DIR`, `LOCAL_REPO`, `IPC_MOUNT`) must
   be in CarapaBox's mount allowlist.
4. Rebuild CarapaBox policies (`build.sh` in carapa-box with
   `SANDBOX_STACKS_DIR` set) so this stack's `policy.wasm` exists, then start
   it: `sandbox_start carapa-brain` with instance `main`.
5. In CarapaBoard set `ENABLE_OBJECTIVES=true`; in the project's settings set
   the Brain container (`carapa-brain-main-agent-1`) and the Brain auth token.

A per-user main running in this stack receives its reachable projects read-only at `/workspace/projects/<name>` when CarapaBoard sends `PROJECT_MOUNTS`; an installed copy of this stack (`SANDBOX_STACKS_DIR/carapa-brain/`) needs the updated `env-passthrough.yaml` and a restart of the instance before the mounts appear.
