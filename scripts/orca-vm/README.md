# RONIN per-workspace environments

`ronin-dev` starts a Debian 12 Compute Engine VM from a private project image. The desktop connects to Orca Server through an IAP-backed SSH forward. The server and forward both listen on loopback. Orca creates linked Git worktrees from the primary clone at `/home/orca/ronin`.

## Prepare a Google Cloud project

Use a billing-enabled project with Compute Engine and IAP TCP forwarding enabled. Your `gcloud` account needs to manage the workspace VMs and images and open IAP tunnels. On the desktop, install `gcloud`, `git`, `gh`, `jq`, `python3`, and OpenSSH. Sign in to `gcloud` and `gh` and have an existing SSH key pair available without a terminal prompt. If the key requires a passphrase, load it into your SSH agent first.

Use an IPv4 VPC and a subnet in the selected zone's region. The recipe uses an ephemeral IPv4 address for VM egress to npm, GitHub, and Codex. It requires the following two ingress rules on the chosen network before creation or resume. Both rules target only VMs with the `ronin-orca` network tag.

| Name | Priority | Action | Source IPv4 ranges |
| --- | ---: | --- | --- |
| `ronin-orca-allow-iap-ssh` | 900 | Allow TCP 22 | `35.235.240.0/20` |
| `ronin-orca-deny-ingress` | 901 | Deny all | `0.0.0.0/0` |

With approval to add the rules, run the following commands in the selected project and network.

```sh
gcloud compute firewall-rules create ronin-orca-allow-iap-ssh \
  --project="$GCE_PROJECT" --network="$GCE_NETWORK" --direction=INGRESS --priority=900 \
  --action=ALLOW --rules=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=ronin-orca
gcloud compute firewall-rules create ronin-orca-deny-ingress \
  --project="$GCE_PROJECT" --network="$GCE_NETWORK" --direction=INGRESS --priority=901 \
  --action=DENY --rules=all --source-ranges=0.0.0.0/0 --target-tags=ronin-orca
```

Configure the project, zone, machine type, disk size in GiB, network, and absolute key path. Substitute the values assigned to your environment.

```sh
./scripts/orca-vm/gce-lifecycle.sh configure "$GCE_PROJECT" "$GCE_ZONE" \
  "$GCE_MACHINE_TYPE" 30 "$GCE_NETWORK" "$HOME/.ssh/id_ed25519"
```

Configuration and image names are stored under the checkout's common Git directory in `orca/ronin-gce.json`, where its linked worktrees can read them. The SSH public key is set as per-instance metadata. The GitHub token comes from `GH_TOKEN`, `GITHUB_TOKEN`, or the current `gh` session, travels through SSH stdin, and is inherited by the Orca Server process. The repository uses GitHub CLI's credential helper so no GitHub token needs to be stored on the VM disk.

## Prepare images and validate

Each image phase creates billable resources. The authentication image includes the Codex session. Keep that image private to project principals who should have access to the session. When Codex sign-in expires, repeat the authentication phase.

```sh
./scripts/orca-vm/gce-image.sh base
./scripts/orca-vm/gce-image.sh auth-start
./scripts/orca-vm/gce-image.sh login
./scripts/orca-vm/gce-image.sh auth-finish
```

Run `login` from your terminal and use the printed device authentication instructions. Run `auth-cancel` to delete an unused authentication VM. The base and authentication VMs have a two-hour lifetime limit and are deleted after successful image creation. Images remain available for future workspaces and continue to incur storage charges. Remove obsolete images in Compute Engine after checking which image names your state references.

```sh
orca vm recipe doctor ronin-dev --json
RONIN_ORCA_VERIFY_REF=refs/heads/YOUR_BRANCH orca vm recipe doctor ronin-dev --provision --json
```

Push the branch before using `RONIN_ORCA_VERIFY_REF`. The provision check runs `orca-ide vm env doctor --run-setup --json` in a temporary worktree at that ref before starting Orca Server, then the recipe doctor deletes the validation VM. Its transcript contains the in-environment check results. In a running Linux workspace, use `orca vm env doctor --run-setup --json` from an Orca terminal or `orca-ide vm env doctor --run-setup --json` over SSH.

On workspace suspension, the VM stops and keeps its disk. Resume restarts the VM and returns a fresh pairing result. Destroy deletes the VM and its boot disk. The “Run on” picker reads the recipe from the primary checkout.

## Run FitApp

Orca setup installs the locked npm dependencies and builds the Vite client with Node.js 24. Use `npm test` for the API and movement smoke tests. Start `npm start` with an `ADMIN_TOKEN` of at least 32 characters supplied through your process environment. For a temporary session, generate it in memory with `export ADMIN_TOKEN="$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"`. FitApp listens on port 8080 and uses a local PGlite database by default.
