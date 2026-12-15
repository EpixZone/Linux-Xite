// Freestanding Linux RV32 bFLT executable. Use the kernel's write and exit
// syscalls so redirection, pipelines, shell status and signals work normally.
#include "ping.h"

__asm__(".section .text.start,\"ax\"\n"
        ".global _start\n"
        "_start: lw a0, 0(sp)\n"
        "addi a1, sp, 4\n"
        "andi sp, sp, -16\n"
        "call ping\n"
        "li a7, 93\n"
        "ecall\n"
        ".previous\n");

static void print(const char *s) {
    unsigned len = 0;
    while (s[len]) len++;
    register int fd __asm__("a0") = 1;
    register const char *buf __asm__("a1") = s;
    register unsigned size __asm__("a2") = len;
    register int nr __asm__("a7") = 64;
    __asm__ volatile("ecall" : "+r"(fd) : "r"(buf), "r"(size), "r"(nr) : "memory");
}

static void number(unsigned value, int width) {
    char buf[11];
    int pos = 10;
    buf[pos] = 0;
    do {
        buf[--pos] = '0' + (value % 10);
        value /= 10;
    } while (value || 10 - pos < width);
    print(buf + pos);
}

int ping(int argc, char **argv) {
    unsigned count = 1;
    if (argc == 4 && argv[1][0] == '-' && argv[1][1] == 'c' && !argv[1][2]) {
        if (argv[2][0] < '1' || argv[2][0] > '4' || argv[2][1]) goto usage;
        count = argv[2][0] - '0';
    } else if (argc != 2) {
        goto usage;
    }
    struct Echo echo;
    const char *host = argv[argc - 1];
    if (!*host || *host == '-') goto usage;
    unsigned i = 0;
    while (host[i]) {
        if (!host_char(host[i]) || i >= sizeof echo.host - 1) goto usage;
        echo.host[i] = host[i];
        i++;
    }
    echo.host[i] = 0;

    print("PING ");
    print(host);
    print("\n");
    unsigned received = 0;
    for (i = 1; i <= count; i++) {
        echo.error[0] = 0;
        echo.micros = UINT32_MAX;
        __asm__ volatile("sw %0, 0(%1)" :: "r"(&echo), "r"(PING_DEVICE) : "memory");
        if (*echo.error || echo.micros == UINT32_MAX) {
            print("ping: ");
            print(*echo.error ? echo.error : "echo device unavailable");
        } else {
            received++;
            print("reply from ");
            print(host);
            print(": seq=");
            number(i, 1);
            print(" time=");
            number(echo.micros / 1000, 1);
            print(".");
            number(echo.micros % 1000, 3);
            print(" ms");
        }
        print("\n");
    }
    number(count, 1);
    print(" transmitted, ");
    number(received, 1);
    print(" received\n");
    return received ? 0 : 1;
usage:
    print("Usage: ping [-c 1-4] HOST\n");
    return 2;
}
