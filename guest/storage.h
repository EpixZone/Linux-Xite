#ifndef LINUX_XITE_STORAGE_H
#define LINUX_XITE_STORAGE_H

#include <stdint.h>

#define STORAGE_DEVICE 0x10003000u
#define STORAGE_CHUNK 2048u
enum StorageAction {
    STORAGE_STATUS, STORAGE_READ, STORAGE_BEGIN, STORAGE_APPEND, STORAGE_COMMIT, STORAGE_UNCHANGED
};

struct StorageTransfer {
    uint32_t action, offset, size;
    int32_t result;
    uint64_t fingerprint;
    uint8_t data[STORAGE_CHUNK];
};

#endif
