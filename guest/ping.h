#ifndef LINUX_XITE_PING_H
#define LINUX_XITE_PING_H

#include <stdint.h>

// A 32-bit store of the physical address triggers one synchronous echo.
// This is a virtual device on the guest bus. The EVX broker enforces policy.
#define PING_DEVICE 0x10001000u
struct Echo {
    char host[254];
    char error[161];
    uint32_t micros;
};

static inline int host_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
           (c >= '0' && c <= '9') || c == '.' || c == '-' || c == ':';
}

#endif
