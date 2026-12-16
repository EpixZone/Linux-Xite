#!/usr/bin/env python3
"""Sign a fresh Linux.epix starter and check its ZIP in a separate node profile."""

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CHUNK = 1024 * 1024
MANIFEST = "content.json"


def read(relative):
    path = ROOT / relative
    if path.resolve() != path or not path.is_file():
        raise ValueError(f"Missing or invalid file: {relative}. Run npm ci and make -C guest.")
    return path.read_bytes()


def public_files():
    files = {name: read(name) for name in (
        "index.html", "icon.svg", "penguin.svg", "style.css", "frame.js", "app.js"
    )}
    for package, source, destination in [
        ("xterm", "lib/xterm.js", "vendor/xterm.js"),
        ("xterm", "css/xterm.css", "vendor/xterm.css"),
        ("xterm", "LICENSE", "licenses/xterm.txt"),
        ("addon-fit", "lib/addon-fit.js", "vendor/addon-fit.js"),
        ("addon-fit", "LICENSE", "licenses/addon-fit.txt")
    ]:
        files[destination] = read(f"node_modules/@xterm/{package}/{source}")
    for name in ("Makefile", "README.md", "machine.c", "cli.h", "ping.c", "ping.h", "ping.ld",
                 "net.c", "net.h", "network.h", "storage.c", "storage.h", "image.py", "smoke.mjs", "storage-smoke.mjs"):
        files[f"guest/{name}"] = read(f"guest/{name}")
    notices = ROOT / "guest/licenses"
    if not notices.is_dir() or not any(notices.iterdir()):
        raise ValueError("Missing guest license notices")
    for notice in notices.iterdir():
        if notice.name.startswith(".") or notice.name == MANIFEST:
            raise ValueError(f"Unexpected guest license file: {notice}")
        files[f"licenses/guest/{notice.name}"] = read(notice.relative_to(ROOT))

    manifest = json.loads(read(MANIFEST))
    program = manifest["evx"]["programs"]["linux"]
    wasm = read("guest/build/linux.wasm")
    image = read("guest/build/Image")
    if not wasm.startswith(b"\x00asm") or len(wasm) > CHUNK:
        raise ValueError("Expected a Linux EVX module up to 1 MiB")
    if not image or len(image) + len(wasm) > 4 * CHUNK:
        raise ValueError("Image missing or EVX program exceeds 4 MiB")
    files[program["entry"]] = wasm
    chunks = [image[i:i+CHUNK] for i in range(0, len(image), CHUNK)]
    for name, chunk in zip(program["dependencies"], chunks, strict=True):
        files[name] = chunk
    return manifest, files


def command(server, profile, action, *args):
    # siteCreate prints key material. Never echo command output or pass a key on argv.
    result = subprocess.run(
        [server, "--data-dir", profile, action, *args],
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
    )
    if result.returncode:
        raise RuntimeError(f"{action} failed ({result.returncode}): {result.stderr.strip()}")
    return result.stdout.strip()


def build(server, author, output, work):
    manifest, files = public_files()
    author.mkdir(mode=0o700, parents=True, exist_ok=False)
    created = command(server, author, "siteCreate")
    match = re.search(r"^Xite address:\s+(epix1[a-z0-9]+)$", created, re.MULTILINE)
    if not match:
        raise RuntimeError("siteCreate did not return a Xite address")
    address = match.group(1)
    xite = author / "data" / address
    content = xite / MANIFEST
    generated = json.loads(content.read_bytes())
    if generated["address"] != address:
        raise RuntimeError("Unexpected address in the generated manifest")
    manifest.update(address=address, address_index=generated["address_index"],
                    inner_path=MANIFEST, signs={})
    content.write_text(json.dumps(manifest), encoding="utf-8")
    for name, data in files.items():
        path = xite / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    command(server, author, "siteSign", address, "--full")
    command(server, author, "siteVerify", address)
    signed = json.loads(content.read_bytes())
    if signed.get("evx") != manifest["evx"] or set(signed["files"]) != files.keys():
        raise RuntimeError("Unexpected signed files or EVX declaration")

    files[MANIFEST] = content.read_bytes()
    archive = work / f"{address}.zip"
    with zipfile.ZipFile(archive, "x", zipfile.ZIP_DEFLATED) as bundle:
        for name, data in sorted(files.items()):
            bundle.writestr(f"{address}/{name}", data)
    # A successful process exit can also mean zero imported Xites.
    verify = work / "verify"
    imported = command(server, verify, "importBundle", archive)
    if f"Imported {address}" not in imported.splitlines():
        raise RuntimeError("The signed ZIP did not import")
    command(server, verify, "siteVerify", address)
    output.mkdir(parents=True, exist_ok=True)
    public = output / address
    public.mkdir()
    for name, data in files.items():
        path = public / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    with archive.open("rb") as src, (output / archive.name).open("xb") as dest:
        shutil.copyfileobj(src, dest)
    print(public)
    print(output / archive.name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="epix-server")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    parser.add_argument("--data-dir", type=Path, help="Retain the private key in a new author profile")
    args = parser.parse_args()
    server = shutil.which(args.server)
    if not server:
        parser.error("Supply --server /path/to/epix-server")
    output = args.output_dir.resolve()
    try:
        with tempfile.TemporaryDirectory(prefix="linux-xite-") as directory:
            work = Path(directory)
            author = args.data_dir.resolve() if args.data_dir else work / "author"
            if author.is_relative_to(ROOT) or author.is_relative_to(output) or output.is_relative_to(author):
                raise ValueError("Choose a new author profile outside the project and public output")
            build(server, author, output, work)
    except (OSError, ValueError, RuntimeError, KeyError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
