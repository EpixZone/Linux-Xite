// EVX network exchanges for machine.c. Build all JSON here. Only bounded
// printable endpoints and base64 payloads cross from guest memory.
#include "net.h"

static char *payload(char *end, const struct Network *msg) {
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    end = append(end, ",\"data_b64\":\"");
    for (unsigned i = 0; i < msg->length; i += 3) {
        unsigned left = msg->length - i;
        unsigned value = msg->data[i] << 16;
        if (left > 1) value |= msg->data[i + 1] << 8;
        if (left > 2) value |= msg->data[i + 2];
        *end++ = digits[value >> 18];
        *end++ = digits[(value >> 12) & 63];
        *end++ = left > 1 ? digits[(value >> 6) & 63] : '=';
        *end++ = left > 2 ? digits[value & 63] : '=';
    }
    return append(end, "\"}");
}

static int numeric_field(const char *key, uint32_t *out) {
    const char *p = field(key);
    if (!p || *p < '0' || *p > '9') return 0;
    uint64_t value = 0;
    while (*p >= '0' && *p <= '9') {
        value = 10 * value + (*p++ - '0');
        if (value > UINT32_MAX) return 0;
    }
    *out = value;
    return 1;
}

static int receive_data(struct Network *msg) {
    int n = decode_data(msg->data, sizeof msg->data);
    if (n < 0) return 0;
    msg->length = n;
    return 1;
}

static char *socket_action(const struct Network *msg, const char *action) {
    char *end = append(request, msg->op == TCP ? "{\"op\":\"network.tcp\"" : "{\"op\":\"network.udp\"");
    return append(append(append(end, ",\"action\":\""), action), "\"");
}

static char *with_handle(const struct Network *msg, const char *action, unsigned handle) {
    return decimal(append(socket_action(msg, action), ",\"handle\":"), handle);
}

static void socket_exchange(struct Network *msg) {
    char *end = append(socket_action(msg, "open"), ",\"host\":\"");
    end = decimal(append(append(end, msg->endpoint), "\",\"port\":"), msg->port);
    uint32_t handle;
    if (!exchange(append(end, "}")) || !numeric_field("\"handle\":", &handle)) {
        broker_error(msg->error);
        return;
    }

    uint32_t sent;
    if (!exchange(payload(with_handle(msg, "send", handle), msg)) ||
        !numeric_field("\"bytes\":", &sent) || sent != msg->length) {
        broker_error(msg->error);
    } else if (exchange(append(with_handle(msg, "receive", handle), ",\"wait_ms\":2000}")) &&
               receive_data(msg)) {
        msg->result = READY;
    } else {
        broker_error(msg->error);
    }
    // Always close a handle, including on partial writes and timeouts.
    exchange(append(with_handle(msg, "close", handle), "}"));
}

static void receive_and_echo(struct Network *msg) {
    if (!exchange(append(request, "{\"op\":\"epix.connect\",\"action\":\"receive\",\"wait_ms\":1000}"))) {
        if (field("\"error\":\"no message\"")) msg->result = NO_MESSAGE;
        else broker_error(msg->error);
        return;
    }
    uint32_t id;
    const char *sender = field("\"address\":\"");
    if (!sender || !numeric_field("\"id\":", &id) || !receive_data(msg)) return;
    for (unsigned i = 0; i < 43; i++) {
        char c = sender[i];
        if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'z')) return;
        msg->endpoint[i] = c;
    }
    if (sender[43] != '"') return;
    msg->endpoint[43] = 0;
    char *end = decimal(append(request, "{\"op\":\"epix.connect\",\"action\":\"reply\",\"id\":"), id);
    if (exchange(payload(end, msg))) msg->result = READY;
    else broker_error(msg->error);
}

static void network_device(uint32_t addr) {
    unsigned offset = addr - MINIRV32_RAM_IMAGE_OFFSET;
    if ((offset & 3) || offset > RAM_SIZE - sizeof(struct Network)) return;
    struct Network *msg = (struct Network *)(ram + offset);
    msg->result = FAILED;
    msg->error[0] = 0;
    if (pending || msg->op == LISTEN) terminal(0);
    if (closed) return;
    if (msg->op == LISTEN) {
        receive_and_echo(msg);
        return;
    }

    // Even a malformed guest must not inject JSON or overrun the 8192-byte request.
    if (msg->length > sizeof msg->data) return;
    unsigned i = 0;
    while (i < sizeof msg->endpoint && msg->endpoint[i]) {
        char c = msg->endpoint[i++];
        if (c < '!' || c > '~' || c == '"' || c == '\\') return;
    }
    if (!i || i == sizeof msg->endpoint) return;
    if (msg->op == TCP || msg->op == UDP) {
        if (msg->op == UDP && msg->length > 1200) return;
        socket_exchange(msg);
    } else if (msg->op == GET) {
        char *end = append(request, "{\"op\":\"network.http\",\"method\":\"GET\",\"url\":\"");
        if (exchange(append(append(end, msg->endpoint), "\",\"data_b64\":\"\"}")) &&
            numeric_field("\"status\":", &msg->status) && receive_data(msg)) {
            msg->truncated = field("\"truncated\":true") != 0;
            msg->result = READY;
        } else broker_error(msg->error);
    } else if (msg->op == SEND) {
        char *end = append(request, "{\"op\":\"epix.connect\",\"action\":\"request\",\"address\":\"");
        if (exchange(payload(append(append(end, msg->endpoint), "\""), msg)) &&
            receive_data(msg)) msg->result = READY;
        else broker_error(msg->error);
    }
}
