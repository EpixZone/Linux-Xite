#include "net.h"
#include "cli.h"

static int same(const char *a, const char *b) {
    while (*a && *a == *b) { a++; b++; }
    return *a == *b;
}

// The device call pauses the virtual CPU. Give Linux time to drain the
// serial queue and deliver pending signals before another blocking call.
static void service_console(void) {
    const int64_t delay[2] = { 0, 50000000 };
    register long clock __asm__("a0") = 1;
    register long flags __asm__("a1") = 0;
    register const int64_t *time __asm__("a2") = delay;
    register long remaining __asm__("a3") = 0;
    register long nr __asm__("a7") = 407; // clock_nanosleep_time64
    __asm__ volatile("ecall" : "+r"(clock) : "r"(flags), "r"(time), "r"(remaining), "r"(nr) : "memory");
}

static int exchange(struct Network *msg) {
    service_console();
    msg->result = FAILED;
    msg->error[0] = 0;
    __asm__ volatile("sw %0, 0(%1)" :: "r"(msg), "r"(NET_DEVICE) : "memory");
    if (msg->result == FAILED) {
        print("net: ");
        print(msg->error[0] ? msg->error : "exchange failed");
        print("\n");
    }
    return msg->result;
}

// Treat all remote bytes as text. Never pass terminal escapes, control
// characters or arbitrary binary data to the user's terminal.
static void display(const uint8_t *bytes, unsigned len) {
    char text[129];
    while (len) {
        unsigned n = len > 128 ? 128 : len;
        for (unsigned i = 0; i < n; i++)
            text[i] = bytes[i] >= 32 && bytes[i] <= 126 ? bytes[i] : '.';
        text[n] = 0;
        print(text);
        bytes += n;
        len -= n;
    }
    print("\n");
}

int main(int argc, char **argv) {
    struct Network msg;
    const char *data = "";
    if (argc == 5 && (same(argv[1], "tcp") || same(argv[1], "udp"))) {
        msg.op = same(argv[1], "tcp") ? TCP : UDP;
        msg.port = 0;
        for (const char *p = argv[3]; *p; p++) {
            if (*p < '0' || *p > '9') goto usage;
            msg.port = msg.port * 10 + (*p - '0');
            if (msg.port > 65535) goto usage;
        }
        if (!msg.port) goto usage;
        data = argv[4];
    } else if (argc == 3 && same(argv[1], "get")) {
        msg.op = GET;
    } else if (argc == 4 && same(argv[1], "send")) {
        msg.op = SEND;
        data = argv[3];
    } else if (argc == 2 && same(argv[1], "listen")) {
        msg.op = LISTEN;
        print("Waiting for one EpixNet message to echo...\n");
        for (int i = 0; i < 30; i++) {
            int result = exchange(&msg);
            if (result == NO_MESSAGE) continue;
            if (result != READY) return 1;
            print("Echoed to ");
            print(msg.endpoint);
            print("\n");
            display(msg.data, msg.length);
            return 0;
        }
        print("net: no message in 30 seconds\n");
        return 1;
    } else {
        goto usage;
    }

    unsigned i = 0;
    while (argv[2][i]) {
        if (i >= sizeof msg.endpoint - 1) goto usage;
        msg.endpoint[i] = argv[2][i];
        i++;
    }
    if (!i) goto usage;
    msg.endpoint[i] = 0;
    msg.length = 0;
    unsigned max = msg.op == UDP ? 1200 : sizeof msg.data;
    while (*data) {
        if (msg.length >= max) goto usage;
        msg.data[msg.length++] = *data++;
    }
    if (msg.op != GET && !msg.length) goto usage;
    if (exchange(&msg) != READY) return 1;
    if (msg.op == GET) {
        print("HTTP ");
        number(msg.status, 1);
        print(msg.truncated ? " (truncated)\n" : "\n");
    }
    display(msg.data, msg.length);
    return 0;
usage:
    print("Usage: net tcp|udp HOST PORT TEXT\n"
          "       net get URL\n"
          "       net send EPIX_ADDRESS TEXT\n"
          "       net listen\n"
          "One exchange, up to 2800 bytes (UDP 1200). Quote text with spaces.\n");
    return 2;
}
