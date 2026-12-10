"""Start a verified local model and run the OpenCode recovery comparison."""

import argparse
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.request import urlopen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--llama", type=Path, required=True)
    parser.add_argument("--gguf", type=Path, required=True)
    parser.add_argument("--device", default="none", help="llama.cpp device name or none for CPU")
    parser.add_argument("--context", type=int, default=24576)
    parser.add_argument("--slots", type=int, default=2)
    parser.add_argument("--gpu-layers", type=int, default=999)
    parser.add_argument("--log", type=Path, default=Path("results/local-model/llama-match.log"))
    args, benchmark = parser.parse_known_args()
    if not benchmark or benchmark.pop(0) != "--" or not benchmark:
        parser.error("Pass recovery_match.py arguments after --.")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    args.log.parent.mkdir(parents=True, exist_ok=True)
    command = [
        str(args.llama.resolve(strict=True)), "-m", str(args.gguf.resolve(strict=True)),
        "--host", "127.0.0.1", "--port", str(port), "--device", args.device,
        "-ngl", str(0 if args.device == "none" else args.gpu_layers), "-c", str(args.context), "-np", str(args.slots),
        "--alias", "qwen3-local", "--reasoning", "off", "--no-webui",
    ]
    with args.log.open("wb") as logs:
        server = subprocess.Popen(command, stdout=logs, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline and server.poll() is None:
                try:
                    with urlopen(origin + "/health", timeout=1) as health:
                        if health.status == 200:
                            break
                except OSError:
                    time.sleep(0.3)
            else:
                raise RuntimeError(f"Local model did not become ready. See {args.log}.")
            script = Path(__file__).with_name("recovery_match.py")
            result = subprocess.run([sys.executable, str(script), *benchmark, "--model-url", origin,
                                     "--model-label", args.gguf.stem])
            return result.returncode
        finally:
            if server.poll() is None:
                server.terminate()
                server.wait(timeout=10)


if __name__ == "__main__":
    sys.exit(main())
