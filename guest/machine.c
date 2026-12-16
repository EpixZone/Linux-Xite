// RV32 no-MMU machine for EVX. No WASI, host filesystem or native sockets.
#include "dtb.h"
#include "ping.h"
#include "storage.h"

static uint32_t read_device(uint32_t addr);
static void write_device(uint32_t addr, uint32_t value);

static uint32_t ram_size;
#define MINI_RV32_RAM_SIZE ram_size
#define MINIRV32_IMPLEMENTATION
#define MINIRV32_HANDLE_MEM_LOAD_CONTROL(addr, value) value = read_device(addr)
#define MINIRV32_HANDLE_MEM_STORE_CONTROL(addr, value)  \
    if ((addr) == 0x11100000) return (value);          \
    write_device((addr), (value))
#include "mini-rv32ima.h"

__attribute__((import_module("evx"), import_name("call")))
extern int call(const char *request, int len, char *response, int capacity);

static struct MiniRV32IMAState cpu;
static uint8_t *ram;
static char request[8192], response[4097];
static const char hex[] = "0123456789abcdef";

static char *append(char *p, const char *text) {
    while (*text) *p++ = *text++;
    return p;
}

static char *decimal(char *p, unsigned n) {
    if (n >= 10) p = decimal(p, n / 10);
    *p++ = '0' + n % 10;
    return p;
}

// EVX emits compact JSON. Only consume the broker's fixed keys, decimal
// counters and bounded base64/hex strings. Never forward guest JSON.
static const char *field(const char *key) {
    for (const char *p = response; *p; p++) {
        int i = 0;
        while (key[i] && p[i] == key[i]) i++;
        if (!key[i]) return p + i;
    }
    return 0;
}

static int exchange(char *end) {
    int n = call(request, end - request, response, sizeof response - 1);
    if (n <= 0 || n >= (int)sizeof response) {
        response[0] = 0;
        return 0;
    }
    response[n] = 0;
    return field("\"ok\":true") != 0;
}

static int base64_digit(char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static int decode_data(uint8_t *out, unsigned capacity) {
    const char *p = field("\"data_b64\":\"");
    if (!p) return -1;
    unsigned bits = 0, value = 0, size = 0;
    while (*p != '"' && *p != '=') {
        int d = base64_digit(*p++);
        if (d < 0) return -1;
        value = (value << 6) | d;
        bits += 6;
        if (bits >= 8) {
            if (size >= capacity) return -1;
            bits -= 8;
            out[size++] = value >> bits;
        }
    }
    return size;
}

static int numeric_field(const char *key, uint32_t *out) {
    const char *p = field(key);
    if (!p || *p < '0' || *p > '9') return 0;
    uint64_t value = 0;
    while (*p >= '0' && *p <= '9') {
        value = 10 * value + (*p++ - '0');
        if (value > UINT32_MAX) return 0;
    }
    if (*p != ',' && *p != '}') return 0;
    *out = value;
    return 1;
}

// Allocate whole Wasm pages beyond the module stack and data. Older brokers
// omit the boot setting. Refuse unsupported values or a failed EVX memory grow.
static int allocate_ram(void) {
    const char *key = "\"guest_ram_bytes\":";
    const unsigned mib = 1024 * 1024, page = 65536;
    ram_size = 32 * mib;
    if (field(key) && !numeric_field(key, &ram_size)) return 0;
    if (ram_size < 32 * mib || ram_size > 128 * mib || ram_size % mib) return 0;
    unsigned base = __builtin_wasm_memory_grow(0, ram_size / page);
    if (base == UINT32_MAX) return 0;
    ram = (uint8_t *)(base * page);
    return 1;
}

static int load_image(void) {
    unsigned offset = 0;
    for (;;) {
        char *end = append(request, "{\"op\":\"program.read\",\"offset\":");
        end = decimal(end, offset);
        if (!exchange(append(end, "}"))) return 0;
        if (!offset && !allocate_ram()) return 0;
        int n = decode_data(ram + offset, ram_size - 4096 - offset);
        if (n < 0) return 0;
        offset += n;
        if (n < 3000) return offset != 0;
    }
}

static int hex_digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static uint8_t input[32768], output[3000];
static unsigned head, tail, pending;
static int closed;

static void terminal(unsigned wait_ms) {
    if (closed) return;
    char *end = append(request, "{\"op\":\"terminal.io\",\"output\":\"");
    for (unsigned i = 0; i < pending; i++) {
        *end++ = hex[output[i] >> 4];
        *end++ = hex[output[i] & 15];
    }
    pending = 0;
    end = decimal(append(end, "\",\"wait_ms\":"), wait_ms);
    if (!exchange(append(end, "}"))) {
        closed = 1;
        return;
    }
    const char *p = field("\"input\":\"");
    if (!p) {
        closed = 1;
        return;
    }
    while (*p != '"') {
        int hi = hex_digit(*p++);
        int lo = hi < 0 ? -1 : hex_digit(*p++);
        if (lo < 0 || tail - head == sizeof input) {
            closed = 1;
            return;
        }
        input[tail++ % sizeof input] = (hi << 4) | lo;
    }
}

static void broker_error(char error[161]) {
    const char *text = field("\"error\":\"");
    if (!text) return;
    unsigned i = 0;
    while (i < 160 && text[i] >= ' ' && text[i] <= '~' &&
           text[i] != '"' && text[i] != '\\') {
        error[i] = text[i];
        i++;
    }
    error[i] = 0;
}

#include "network.h"

static void ping_device(uint32_t addr) {
    unsigned offset = addr - MINIRV32_RAM_IMAGE_OFFSET;
    if ((offset & 3) || offset > ram_size - sizeof(struct Echo)) return;
    struct Echo *msg = (struct Echo *)(ram + offset);
    unsigned i = 0;
    while (i < sizeof msg->host && host_char(msg->host[i])) i++;
    if (!i || i == sizeof msg->host || msg->host[i]) return;

    if (pending) terminal(0);
    if (closed) return;
    char *end = append(request, "{\"op\":\"network.ping\",\"host\":\"");
    end = append(end, msg->host);
    if (!exchange(append(end, "\"}"))) {
        broker_error(msg->error);
        return;
    }
    const char *p = field("\"micros\":");
    if (!p || *p < '0' || *p > '9') return;
    unsigned micros = 0;
    while (*p >= '0' && *p <= '9') micros = micros * 10 + (*p++ - '0');
    msg->micros = micros;
}

// Stop can close the UART before the last warning is visible. Report an
// incomplete save through the exit code as well, including quota failures.
static int snapshot_pending;

static void storage_device(uint32_t addr) {
    unsigned offset = addr - MINIRV32_RAM_IMAGE_OFFSET;
    static uint64_t last_snapshot;
    if ((offset & 7) || offset > ram_size - sizeof(struct StorageTransfer)) return;
    struct StorageTransfer *msg = (struct StorageTransfer *)(ram + offset);
    msg->result = -1;
    char *end = append(request, "{\"op\":\"terminal.storage\",\"operation\":{\"action\":\"");
    switch (msg->action) {
        case STORAGE_UNCHANGED:
            msg->result = last_snapshot && last_snapshot == msg->fingerprint;
            return;
        case STORAGE_STATUS: end = append(end, "status\""); break;
        case STORAGE_READ:
            end = decimal(append(end, "read\",\"offset\":"), msg->offset);
            break;
        case STORAGE_BEGIN:
            snapshot_pending = 1;
            end = append(end, "begin\"");
            break;
        case STORAGE_APPEND:
            if (msg->size > STORAGE_CHUNK) return;
            end = decimal(append(end, "append\",\"offset\":"), msg->offset);
            end = append(end, ",\"data_b64\":\"");
            for (unsigned i = 0; i < msg->size; i += 3) {
                static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
                unsigned a = msg->data[i];
                unsigned b = i + 1 < msg->size ? msg->data[i + 1] : 0;
                unsigned c = i + 2 < msg->size ? msg->data[i + 2] : 0;
                *end++ = alphabet[a >> 2];
                *end++ = alphabet[((a & 3) << 4) | (b >> 4)];
                *end++ = i + 1 < msg->size ? alphabet[((b & 15) << 2) | (c >> 6)] : '=';
                *end++ = i + 2 < msg->size ? alphabet[c & 63] : '=';
            }
            *end++ = '"';
            break;
        case STORAGE_COMMIT:
            end = decimal(append(end, "commit\",\"bytes\":"), msg->offset);
            break;
        default: return;
    }
    if (!exchange(append(end, "}}"))) return;
    if (msg->action == STORAGE_STATUS) {
        msg->result = (field("\"enabled\":true") ? 1 : 0) | (field("\"shutdown\":true") ? 2 : 0);
    } else if (msg->action == STORAGE_READ) {
        msg->result = decode_data(msg->data, STORAGE_CHUNK);
    } else {
        if (msg->action == STORAGE_COMMIT) {
            last_snapshot = msg->fingerprint;
            snapshot_pending = 0;
        }
        msg->result = msg->action == STORAGE_APPEND ? (int)msg->size : 0;
    }
}

static uint8_t line_control;
static int uart_ready;

static uint32_t read_device(uint32_t addr) {
    switch (addr) {
        case 0x10000000:
            // Keep typeahead queued while Linux probes the UART at boot.
            if (!uart_ready || (line_control & 0x80) || head == tail) return 0;
            return input[head++ % sizeof input];
        case 0x10000003: return line_control;
        case 0x10000005: return 0x60 | (uart_ready && head != tail);
        case 0x1100bff8: return cpu.timerl;
        case 0x1100bffc: return cpu.timerh;
        default: return 0;
    }
}

static void write_device(uint32_t addr, uint32_t value) {
    switch (addr) {
        case 0x10000000:
            // With the 16550 divisor latch selected, the data register sets baud.
            if (!(line_control & 0x80) && !closed) {
                uart_ready = 1;
                output[pending++] = value;
                if (pending == sizeof output) terminal(0);
            }
            break;
        case 0x10000003: line_control = value; break;
        case 0x11004000: cpu.timermatchl = value; break;
        case 0x11004004: cpu.timermatchh = value; break;
        case PING_DEVICE: ping_device(value); break;
        case NET_DEVICE: network_device(value); break;
        case STORAGE_DEVICE: storage_device(value); break;
    }
}

int run(void) {
    if (!load_image()) return 1;
    // Reserve the final page for the device tree and set its big-endian
    // memory size before Linux probes RAM.
    _Static_assert(sizeof dtb <= 4096, "Device tree must fit in one page");
    unsigned dtb_offset = ram_size - sizeof dtb;
    __builtin_memcpy(ram + dtb_offset, dtb, sizeof dtb);
    uint32_t usable = __builtin_bswap32(ram_size - 4096);
    __builtin_memcpy(ram + dtb_offset + DTB_RAM_OFFSET, &usable, sizeof usable);
    cpu.pc = MINIRV32_RAM_IMAGE_OFFSET;
    cpu.regs[11] = cpu.pc + dtb_offset;
    cpu.extraflags = 3; // boot in machine mode

    // Run at 32 instructions per virtual microsecond. While the hart waits
    // for interrupts, advance the timer and let EVX sleep until a key arrives.
    unsigned elapsed = 0, last_io = 0;
    while (!closed) {
        int status = MiniRV32IMAStep(&cpu, ram, 0, elapsed, 1024);
        elapsed = 32;
        if (status == 1) elapsed = 1000;
        else if (status != 0) {
            if (pending) terminal(0);
            if (status != 0x5555 && status != 0x7777) return 2;
            return snapshot_pending ? 3 : 0;
        }
        if (cpu.timerl - last_io >= 100000 ||
            (pending && (status == 1 || cpu.timerl - last_io >= 8000))) {
            terminal((status == 1 && !pending && head == tail) ? 100 : 0);
            last_io = cpu.timerl;
        }
    }
    return 0;
}
