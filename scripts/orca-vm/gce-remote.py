import argparse
import json
import os
from pathlib import Path
import selectors
import signal
import socket
import subprocess
import sys
import tempfile
import time


STARTUP_SECONDS = 45
STARTUP_OUTPUT_LIMIT = 64 * 1024


def report(message, token):
    if message:
        print(message.replace(token, "[redacted]").rstrip(), file=sys.stderr, flush=True)


def git(project, env, *args):
    command = ["git", "-C", str(project), *map(str, args)]
    result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                            text=True, errors="replace", timeout=120)
    token = env["GH_TOKEN"]
    report(result.stderr, token)
    if result.returncode:
        report(result.stdout, token)
        raise RuntimeError(f"git {args[0]} exited with status {result.returncode}.")
    return result.stdout.strip()


def fetch(project, env, ref):
    git(project, env, "check-ref-format", ref)
    git(project, env, "fetch", "--no-tags", "origin", ref)
    return git(project, env, "rev-parse", "--verify", "FETCH_HEAD^{commit}")


def verify_checkout(project, env, ref):
    full_ref = ref if ref.startswith("refs/") else f"refs/heads/{ref}"
    commit = fetch(project, env, full_ref)
    with tempfile.TemporaryDirectory(prefix="fitapp-orca-doctor-") as directory:
        worktree = Path(directory).resolve() / "checkout"
        git(project, env, "worktree", "add", "--detach", worktree, commit)
        try:
            command = ["orca-ide", "vm", "env", "doctor", "--path", str(worktree),
                       "--run-setup", "--json"]
            result = subprocess.run(command, cwd=worktree, env=env, stdin=subprocess.DEVNULL,
                                    capture_output=True, text=True, errors="replace", timeout=300)
            token = env["GH_TOKEN"]
            report(result.stderr, token)
            report(result.stdout, token)
            if result.returncode:
                raise RuntimeError(f"Orca environment doctor exited with status {result.returncode}.")
            doctor = json.loads(result.stdout)
            if not isinstance(doctor, dict) or doctor.get("ok") is not True:
                raise RuntimeError("Orca environment doctor returned an unsuccessful result.")
        finally:
            git(project, env, "worktree", "remove", "--force", worktree)


def drain_server_output(streams):
    # Keep the runtime's pipes open after this SSH command exits, discarding subsequent logs.
    if os.fork() != 0:
        return
    try:
        os.setsid()
        with open(os.devnull, "rb+") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        while streams.get_map():
            for key, _ in streams.select():
                if not os.read(key.fd, 65536):
                    streams.unregister(key.fileobj)
    finally:
        os._exit(0)


def stop_server(server):
    if server.poll() is not None:
        return
    try:
        try:
            os.killpg(server.pid, signal.SIGTERM)
        except PermissionError:
            server.terminate()
        server.wait(timeout=5)
    except ProcessLookupError:
        pass
    except subprocess.TimeoutExpired:
        try:
            os.killpg(server.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            server.kill()
        server.wait()


def keep_diagnostics(diagnostics, data):
    diagnostics.extend(data)
    del diagnostics[:-STARTUP_OUTPUT_LIMIT]


def wait_for_recipe(server, streams, diagnostics, project):
    output = bytearray()
    deadline = time.monotonic() + STARTUP_SECONDS
    remaining = deadline - time.monotonic()
    while remaining > 0:
        for key, _ in streams.select(remaining):
            data = os.read(key.fd, 4096)
            if not data:
                streams.unregister(key.fileobj)
                if key.fileobj is server.stdout:
                    raise RuntimeError("Orca server closed stdout before returning a recipe result.")
                continue
            if key.fileobj is server.stderr:
                keep_diagnostics(diagnostics, data)
                continue
            output.extend(data)
            if len(output) > STARTUP_OUTPUT_LIMIT:
                raise RuntimeError("Orca server recipe output exceeded the startup limit.")
            try:
                result = json.loads(output)
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            if (not isinstance(result, dict) or result.get("projectRoot") != str(project)
                    or not isinstance(result.get("pairingCode"), str) or not result["pairingCode"]):
                raise RuntimeError("Orca server returned an invalid recipe result.")
            return result
        remaining = deadline - time.monotonic()
    raise RuntimeError(f"Orca server did not return a recipe result in {STARTUP_SECONDS} seconds.")


def start_orca(project, port, tunnel_port, env):
    command = ["orca-ide", "serve", "--port", str(port), "--bind", "127.0.0.1",
               "--project-root", str(project), "--pairing-address", f"ws://127.0.0.1:{tunnel_port}",
               "--recipe-json"]
    diagnostics = bytearray()
    server = subprocess.Popen(command, cwd=project, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        with selectors.PollSelector() as streams:
            streams.register(server.stderr, selectors.EVENT_READ)
            streams.register(server.stdout, selectors.EVENT_READ)
            result = wait_for_recipe(server, streams, diagnostics, project)
            if server.poll() is not None:
                raise RuntimeError(f"Orca server exited with status {server.returncode} during startup.")
            encoded = json.dumps(result, separators=(",", ":"))
            if env["GH_TOKEN"] in encoded:
                raise RuntimeError("Orca server returned an unsafe recipe result.")
            drain_server_output(streams)
        print(encoded, flush=True)
    except BaseException:
        try:
            stop_server(server)
        finally:
            # Startup errors can contain credential-helper output. The JSON on stdout is never logged.
            os.set_blocking(server.stderr.fileno(), False)
            keep_diagnostics(diagnostics, server.stderr.read() or b"")
            report(diagnostics.decode(errors="replace"), env["GH_TOKEN"])
        raise
    finally:
        server.stdout.close()
        server.stderr.close()


def port_number(value):
    port = int(value)
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("port must be between 1 and 65535")
    return port


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("project_root", type=Path)
    parser.add_argument("repo_ref")
    parser.add_argument("port", type=port_number)
    parser.add_argument("tunnel_port", type=port_number)
    parser.add_argument("verify_ref")
    parser.add_argument("mode", choices=("create", "resume"), nargs="?", default="create")
    args = parser.parse_args()

    token = sys.stdin.readline(4096).strip()
    if not token or len(token) >= 4095 or any(character.isspace() for character in token):
        print("Provide the GitHub credential on stdin as a single line.", file=sys.stderr)
        return 1
    env = {**os.environ, "GH_TOKEN": token, "GIT_TERMINAL_PROMPT": "0",
           "ORCA_INSTANCE_ID": socket.gethostname()}
    try:
        project = args.project_root.resolve(strict=True)
        if git(project, env, "rev-parse", "--show-toplevel") != str(project):
            raise RuntimeError("The provisioned project path is not the repository root.")
        if args.mode == "create":
            primary_ref = f"refs/heads/{args.repo_ref}"
            if git(project, env, "symbolic-ref", "HEAD") != primary_ref:
                raise RuntimeError(f"The provisioned checkout must be on branch {args.repo_ref}.")
            commit = fetch(project, env, primary_ref)
            git(project, env, "merge", "--ff-only", commit)
            if args.verify_ref:
                verify_checkout(project, env, args.verify_ref)
        start_orca(project, args.port, args.tunnel_port, env)
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        report(f"FitApp Orca environment failed: {error}", token)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
