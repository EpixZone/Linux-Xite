// Freestanding Linux RV32 bFLT executable. Use the kernel's write and exit
// syscalls so redirection, pipelines, shell status and signals work normally.

__asm__(".section .text.start,\"ax\"\n"
        ".global _start\n"
        "_start: lw a0, 0(sp)\n"
        "addi a1, sp, 4\n"
        "andi sp, sp, -16\n"
        "call main\n"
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

static inline void number(unsigned value, int width) {
    char buf[11];
    int pos = 10;
    buf[pos] = 0;
    do {
        buf[--pos] = '0' + (value % 10);
        value /= 10;
    } while (value || 10 - pos < width);
    print(buf + pos);
}
