"""Build a self-contained Linux image using the pinned RV32 no-MMU demo."""
from hashlib import sha256
from pathlib import Path
from struct import pack
from urllib.request import urlopen
from zipfile import ZipFile


BUILD = Path("build")
CPU = "mini-rv32ima/84858f58cb41899705e2ff2d6ee3b2d5c0795bfe/mini-rv32ima"
IMAGES = "mini-rv32ima-images/7da8c6e486b7d510426b5c2283cd338abcf04eb7/images"
ZIP = "linux-6.1.14-rv32nommu-cnl-1.zip"
INITRAMFS = 1644484


def fetch(directory, name, digest):
    path = BUILD / name
    if path.is_file():
        data = path.read_bytes()
    else:
        url = f"https://raw.githubusercontent.com/cnlohr/{directory}/{name}"
        with urlopen(url, timeout=45) as response:
            data = response.read(2 * 1024 * 1024)
    if sha256(data).hexdigest() != digest:
        raise ValueError(f"Invalid checksum for {name}. Remove build/ and retry.")
    if not path.is_file():
        path.write_bytes(data)
    return data


def padded(data, alignment=4):
    return data + bytes(-len(data) % alignment)


def flat(code, stack=16384):
    # Linux bFLT v4, RAM-loaded, no relocations. See include/uapi/linux/flat.h
    # and fs/binfmt_flat.c. PC-relative code has no writable data segment.
    code = padded(code, 16)
    end = 64 + len(code)
    header = pack(">4s15I", b"bFLT", 4, 64, end, end, end, stack, end, 0, 1, *([0] * 6))
    return header + code


def read_entry(image, pos):
    if image[pos:pos + 6] != b"070701":
        raise ValueError("Expected an uncompressed newc archive")
    fields = [int(image[pos + i:pos + i + 8], 16) for i in range(6, 110, 8)]
    pos += 110
    name = bytes(image[pos:pos + fields[11] - 1])
    pos = (pos + fields[11] + 3) & ~3
    data = image[pos:pos + fields[6]]
    pos = (pos + fields[6] + 3) & ~3
    return pos, fields, name, data


def initramfs(image, ping, net, storage):
    # Edit the uncompressed newc records in place in the kernel's initramfs
    # section. Do not extract archive paths, device nodes or symlinks onto disk.
    changes = {
        b"bin/ping": ping,
        b"bin/net": net,
        b"etc/hostname": b"linux\n",
        b"etc/inittab": (
            b"::sysinit:/bin/mount -t proc proc /proc\n"
            b"::sysinit:/bin/mkdir -p /dev/pts /dev/shm\n"
            b"::sysinit:/bin/mount -a\n"
            b"::sysinit:/bin/hostname -F /etc/hostname\n"
            b"::sysinit:/bin/epix-storage restore\n"
            b"::once:/bin/sh /etc/epix-storage-monitor\n"
            b"ttyS0::respawn:/bin/sh -l\n"
            b"::shutdown:/bin/epix-storage save\n"
            b"::shutdown:/bin/sync\n"
        ),
        b"etc/profile": (
            b"export PATH=/bin:/sbin:/usr/bin:/usr/sbin TERM=vt100 EDITOR=vi\n"
            b"export HOME=/root USER=root\ncd /root\n"
            b"export PS1='root@linux:\\w# '\n"
            b"echo Linux.epix\n"
            b"uname -srmo\n"
        ),
    }
    additions = {
        b"bin/epix-storage": (0o100755, storage),
        b"etc/epix-storage-monitor": (0o100644,
            b"/bin/epix-storage enabled || exit 0\n"
            b"ticks=0\n"
            b"while :; do\n"
            b"    if /bin/epix-storage stopping; then /sbin/poweroff; exit; fi\n"
            b"    sleep 1\n"
            b"    ticks=$((ticks+1))\n"
            b"    if [ \"$ticks\" -ge 15 ]; then /bin/epix-storage periodic; ticks=0; fi\n"
            b"done\n"),
    }
    pos = INITRAMFS
    archive = bytearray()
    while True:
        pos, fields, name, data = read_entry(image, pos)
        if name.startswith(b"root/"):
            continue  # Discard unrelated demo binaries.
        # Reuse the record of the unused getconf demo for the network tool.
        if name == b"usr/bin/getconf":
            name = b"bin/net"
            fields[11] = len(name) + 1
        if name in changes:
            data = changes.pop(name)
            fields[6] = len(data)
            if name == b"bin/ping":
                fields[1] = 0o100755
        if name == b"TRAILER!!!":
            for inode, (path, (mode, contents)) in enumerate(additions.items(), 0xff00):
                metadata = [inode, mode, 0, 0, 1, 0, len(contents), 0, 0, 0, 0, len(path) + 1, 0]
                entry = b"070701" + b"".join(b"%08X" % n for n in metadata)
                archive += padded(entry + path + b"\x00") + padded(contents)
        header = b"070701" + b"".join(b"%08X" % n for n in fields)
        archive += padded(header + name + b"\x00") + padded(data)
        if name == b"TRAILER!!!":
            break
    if changes or len(archive) > pos - INITRAMFS:
        raise ValueError("Unexpected initramfs layout")
    image[INITRAMFS:pos] = archive.ljust(pos - INITRAMFS, b"\x00")


def main():
    fetch(CPU, "mini-rv32ima.h",
          "049b916d9ad628fbe9f67fd3401412c0100b0369efc93acdf81c0c0d51293dc1")
    dtb = bytearray(fetch(CPU, "sixtyfourmb.dtb",
                          "0a840b89dc793b0e9d781b69e0c2df7640747708dd2e212acd9667da6c1760d8"))
    # Offsets in this exact dtb are from upstream mini-rv32ima.c.
    dtb[0xc0:0xc0 + 54] = b"console=ttyS0 quiet".ljust(54, b"\0")
    (BUILD / "dtb.h").write_text(
        "#define DTB_RAM_OFFSET 0x13c\nstatic const unsigned char dtb[] = {"
        + ",".join(map(str, dtb)) + "};\n"
    )
    fetch(IMAGES, ZIP, "add651195348b538c309becb39c5f8ef4f9d15ec275a2954b02016fc38091393")
    with ZipFile(BUILD / ZIP) as archive:
        image = bytearray(archive.read("Image"))
    # Storage traverses up to 12 directories with a separate buffer per level.
    initramfs(image, flat((BUILD / "ping.bin").read_bytes()), flat((BUILD / "net.bin").read_bytes()),
              flat((BUILD / "storage.bin").read_bytes(), stack=32768))
    (BUILD / "Image").write_bytes(image)


if __name__ == "__main__":
    main()
