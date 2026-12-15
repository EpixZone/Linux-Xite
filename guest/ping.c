#include "ping.h"
#include "cli.h"

int main(int argc, char **argv) {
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
