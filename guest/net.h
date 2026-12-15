#ifndef LINUX_XITE_NET_H
#define LINUX_XITE_NET_H

#include <stdint.h>

// One store requests one bounded text exchange through the EVX broker.
#define NET_DEVICE 0x10002000u
enum NetOp { TCP, UDP, GET, SEND, LISTEN };
enum NetResult { FAILED, READY, NO_MESSAGE };

struct Network {
    uint32_t op, port, length, status, truncated, result;
    char endpoint[1025];
    uint8_t data[2800];
    char error[161];
};

#endif
