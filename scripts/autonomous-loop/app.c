#include <stdio.h>
#include <stdlib.h>

int main(int argc, char *argv[]) {
    if (argc != 2) return 2;
    char *end;
    long seconds = strtol(argv[1], &end, 10);
    if (end == argv[1] || *end != '\0' || seconds < 0 || seconds > 86400) return 2;
    printf("%ld\n", seconds);
    return 0;
}
