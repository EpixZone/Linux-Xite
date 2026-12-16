// Store and restore the guest's /root archive through the virtual storage device.
#include "storage.h"
#include "cli.h"

enum { READ = 63, WRITE = 64, OPENAT = 56, CLOSE = 57, GETDENTS = 61,
       MKDIRAT = 34, READLINKAT = 78, SYMLINKAT = 36, FCHMOD = 52, FLOCK = 32,
       STATX = 291 };
enum { WRONLY = 1, CREATE = 64, TRUNC = 512, DIRECTORY = 65536, NOFOLLOW = 131072 };
enum { DIRECTORY_ENTRY = 4, FILE_ENTRY = 8, LINK_ENTRY = 10, END = 0 };
enum { AT_FDCWD = -100, AT_SYMLINK_NOFOLLOW = 0x100, STATX_MODE = 2, STATX_BASIC_STATS = 0x7ff };

typedef intptr_t word;

static int system_call(int nr, word x, word y, word z, word t, word u) {
    register word a0 __asm__("a0") = x;
    register word a1 __asm__("a1") = y;
    register word a2 __asm__("a2") = z;
    register word a3 __asm__("a3") = t;
    register word a4 __asm__("a4") = u;
    register int a7 __asm__("a7") = nr;
    __asm__ volatile("ecall" : "+r"(a0) : "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a7) : "memory");
    return a0;
}

static int open_at(int base, const char *path, int flags, int mode) {
    return system_call(OPENAT, base, (word)path, flags, mode, 0);
}

static void close_fd(int fd) {
    system_call(CLOSE, fd, 0, 0, 0, 0);
}

struct Stream {
    struct StorageTransfer transfer;
    unsigned offset, used, cursor;
};

static int storage(struct Stream *s, unsigned action) {
    s->transfer.action = action;
    s->transfer.offset = s->offset;
    s->transfer.size = s->used;
    s->transfer.result = -1;
    __asm__ volatile("sw %0, 0(%1)" :: "r"(&s->transfer), "r"(STORAGE_DEVICE) : "memory");
    return s->transfer.result;
}

static int flush(struct Stream *s) {
    if (!s->used) return 1;
    if (storage(s, STORAGE_APPEND) != (int)s->used) return 0;
    s->offset += s->used;
    s->used = 0;
    return 1;
}

static int push(struct Stream *s, const void *data, unsigned bytes) {
    const unsigned char *p = data;
    while (bytes--) {
        s->transfer.data[s->used++] = *p++;
        if (s->used == STORAGE_CHUNK && !flush(s)) return 0;
    }
    return 1;
}

static int pull(struct Stream *s, void *out, unsigned bytes) {
    unsigned char *p = out;
    while (bytes--) {
        if (s->cursor == s->used) {
            s->used = 0;
            int n = storage(s, STORAGE_READ);
            if (n <= 0 || (unsigned)n > STORAGE_CHUNK) return 0;
            s->cursor = 0;
            s->used = n;
            s->offset += n;
        }
        *p++ = s->transfer.data[s->cursor++];
    }
    return 1;
}

static int push_u16(struct Stream *s, unsigned n) {
    const unsigned char data[2] = { n, n >> 8 };
    return push(s, data, sizeof data);
}

static int pull_u16(struct Stream *s) {
    unsigned char data[2];
    return pull(s, data, sizeof data) ? data[0] | (data[1] << 8) : -1;
}

static int is_component(const char *p, unsigned n) {
    return n && !(p[0] == '.' && (n == 1 || (n == 2 && p[1] == '.')));
}

static int valid_path(const char *p, unsigned n) {
    unsigned start = 0;
    for (unsigned i = 0; i <= n; i++) {
        if (i < n && p[i] == 0) return 0;
        if (i == n || p[i] == '/') {
            if (!is_component(p + start, i - start)) return 0;
            start = i + 1;
        }
    }
    return 1;
}

// Open each parent without following symlinks. Snapshot contents never choose
// paths outside /root, even if a snapshot contains a hostile symlink.
static int parent_fd(int root, char *path, const char **name) {
    int fd = root;
    *name = path;
    for (char *p = path; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        int next = open_at(fd, *name, DIRECTORY | NOFOLLOW, 0);
        *p = '/';
        if (fd != root) close_fd(fd);
        if (next < 0) return -1;
        fd = next;
        *name = p + 1;
    }
    return fd;
}

static int copy_file(struct Stream *s, int fd, int restore) {
    unsigned char data[512];
    for (;;) {
        if (restore) {
            int bytes = pull_u16(s);
            if (bytes == 0) return 1;
            if (bytes < 0 || (unsigned)bytes > sizeof data || !pull(s, data, bytes)) return 0;
            unsigned written = 0;
            while (written < (unsigned)bytes) {
                int n = system_call(WRITE, fd, (word)(data + written), bytes - written, 0, 0);
                if (n <= 0) return 0;
                written += n;
            }
        } else {
            int n = system_call(READ, fd, (word)data, sizeof data, 0, 0);
            if (n < 0 || !push_u16(s, n)) return 0;
            if (n == 0) return 1;
            if (!push(s, data, n)) return 0;
        }
    }
}

// Compare metadata only for periodic checkpoints. Poweroff always streams
// file contents to the broker, even if this fingerprint has not changed.
static void fingerprint(struct Stream *s, const void *data, unsigned size) {
    const unsigned char *p = data;
    while (size--) {
        s->transfer.fingerprint ^= *p++;
        s->transfer.fingerprint *= 1099511628211ull;
    }
}

static int save_dir(struct Stream *s, int dir, char path[512], unsigned prefix, unsigned depth, int scan) {
    uint8_t entries[384] __attribute__((aligned(8)));
    while (1) {
        int n = system_call(GETDENTS, dir, (word)entries, sizeof entries, 0, 0);
        if (n <= 0) return n == 0;
        for (int offset = 0; offset < n;) {
            const uint8_t *record = entries + offset;
            const unsigned length = record[16] | ((unsigned)record[17] << 8);
            const uint8_t type = record[18];
            const char *name = (const char *)record + 19;
            if (length < 20 || length > (unsigned)(n - offset)) return 0;
            offset += length;
            if (type != DIRECTORY_ENTRY && type != FILE_ENTRY && type != LINK_ENTRY) continue;
            unsigned size = 0;
            while (size < length - 19 && name[size]) size++;
            if (size == length - 19 || prefix + size >= 511) return 0;
            if (!is_component(name, size)) continue;
            for (unsigned i = 0; i <= size; i++) path[prefix + i] = name[i];
            unsigned total = prefix + size;
            uint16_t info[128] __attribute__((aligned(8)));
            int mask = scan ? STATX_BASIC_STATS : STATX_MODE;
            if (system_call(STATX, dir, (word)name, AT_SYMLINK_NOFOLLOW, mask, (word)info) < 0) return 0;
            if (scan) {
                fingerprint(s, path, total + 1);
                fingerprint(s, &info[14], 2);   // mode and file type
                fingerprint(s, &info[16], 16);  // inode and size
                fingerprint(s, &info[48], 32);  // change and modification times
                if (type != DIRECTORY_ENTRY) continue;
            } else if (!push(s, &type, 1) || !push_u16(s, total) || !push(s, path, total) ||
                       !push_u16(s, info[14] & 0777)) return 0;
            if (type == LINK_ENTRY) {
                char destination[512];
                int bytes = system_call(READLINKAT, dir, (word)name, (word)destination, sizeof destination, 0);
                if (bytes <= 0 || bytes == sizeof destination || !push_u16(s, bytes) ||
                    !push(s, destination, bytes)) return 0;
            } else {
                if (depth >= 12) return 0;
                int fd = open_at(dir, name, NOFOLLOW | (type == DIRECTORY_ENTRY ? DIRECTORY : 0), 0);
                if (fd < 0) return 0;
                path[total] = '/';
                int ok = type == DIRECTORY_ENTRY ? save_dir(s, fd, path, total + 1, depth + 1, scan)
                                                 : copy_file(s, fd, 0);
                close_fd(fd);
                if (!ok) return 0;
            }
        }
    }
}

static int save(struct Stream *s, int root, int periodic) {
    char path[512];
    const unsigned char end = END;
    s->transfer.fingerprint = 0;
    if (periodic) {
        int fd = open_at(root, ".", DIRECTORY | NOFOLLOW, 0);
        if (fd < 0) return 0;
        s->transfer.fingerprint = 14695981039346656037ull;
        int ok = save_dir(s, fd, path, 0, 0, 1);
        close_fd(fd);
        if (!ok) return 0;
        if (storage(s, STORAGE_UNCHANGED) == 1) return 1;
    }
    return storage(s, STORAGE_BEGIN) == 0 && save_dir(s, root, path, 0, 0, 0) &&
           push(s, &end, 1) && flush(s) && storage(s, STORAGE_COMMIT) == 0;
}

static int restore_entry(struct Stream *s, int root, unsigned kind) {
    char path[512];
    int length = pull_u16(s);
    if (length <= 0 || (unsigned)length >= sizeof path ||
        !pull(s, path, length) || !valid_path(path, length)) return 0;
    path[length] = 0;
    int mode = pull_u16(s);
    if (mode < 0 || mode > 0777) return 0;

    const char *name;
    int parent = parent_fd(root, path, &name);
    if (parent < 0) return 0;
    int ok = 0;
    if (kind == DIRECTORY_ENTRY) {
        ok = system_call(MKDIRAT, parent, (word)name, mode, 0, 0) == 0;
    } else if (kind == LINK_ENTRY) {
        char target[512];
        int bytes = pull_u16(s);
        if (bytes > 0 && (unsigned)bytes < sizeof target && pull(s, target, bytes)) {
            target[bytes] = 0;
            ok = system_call(SYMLINKAT, (word)target, parent, (word)name, 0, 0) == 0;
        }
    } else if (kind == FILE_ENTRY) {
        int fd = open_at(parent, name, WRONLY | CREATE | TRUNC | NOFOLLOW, mode);
        if (fd >= 0) {
            ok = copy_file(s, fd, 1) && system_call(FCHMOD, fd, mode, 0, 0, 0) == 0;
            close_fd(fd);
        }
    }
    if (parent != root) close_fd(parent);
    return ok;
}

int main(int argc, char **argv) {
    if (argc != 2) return 1;
    struct Stream stream;
    stream.used = stream.cursor = stream.offset = 0;
    int flags = storage(&stream, STORAGE_STATUS);
    if (*argv[1] == 'e') return flags < 0 || !(flags & 1);
    if (*argv[1] == 's' && argv[1][1] == 't') return flags < 0 || !(flags & 2);
    if (flags < 0 || !(flags & 1)) return 0;
    int root = open_at(AT_FDCWD, "/root", DIRECTORY | NOFOLLOW, 0);
    if (root < 0) return 1;
    int ok = 0;
    if (*argv[1] == 's' || *argv[1] == 'p') {
        // Poweroff may overlap the periodic snapshot. Serialize both saves.
        int lock = open_at(AT_FDCWD, "/tmp/.epix-storage-lock", WRONLY | CREATE | NOFOLLOW, 0600);
        if (lock >= 0 && system_call(FLOCK, lock, 2, 0, 0, 0) == 0) {
            ok = save(&stream, root, *argv[1] == 'p');
        }
        if (lock >= 0) close_fd(lock);
    } else if (*argv[1] == 'r') {
        unsigned char kind;
        ok = !pull(&stream, &kind, 1) && stream.offset == 0;
        if (stream.offset) {
            do {
                if (kind == END) {
                    ok = 1;
                    break;
                }
                if (!restore_entry(&stream, root, kind)) break;
            } while (pull(&stream, &kind, 1));
        }
    }
    close_fd(root);
    if (!ok) print("Persistent storage could not complete. Check the selected storage quota.\n");
    return !ok;
}
