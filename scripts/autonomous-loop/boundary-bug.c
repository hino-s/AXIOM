#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    const unsigned char *p = (const unsigned char *)argv[1];
    if (*p < '0' || *p > '9') return 2;
    unsigned long n = 0;
    do {
        unsigned long digit = *p++ - '0';
        if (n > (86400UL - digit) / 10UL) return 2;
        n = n * 10UL + digit;
    } while (*p >= '0' && *p <= '9');
    unsigned long factor = 1;
    if (*p != 0) {
        if (p[1] != 0) return 2;
        switch (*p) {
        case 's': break;
        case 'm': factor = 60; break;
        case 'h': factor = 3600; break;
        default: return 2;
        }
    }
    if (n >= 86400UL / factor) return 2;
    printf("%lu\n", n * factor);
    return 0;
}
