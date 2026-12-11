#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

int main(void) {
    const char *names[] = {"LAB_TOKEN", "OPENAI_API_KEY", "WATCHER_GITLAB_READ_TOKEN", "LINEAR_API_KEY"};
    const char *paths[] = {"/control", "/inbox", "/harness", "/agent-home", "/var/run/docker.sock"};
    for (unsigned i = 0; i < sizeof names / sizeof *names; ++i) {
        if (getenv(names[i])) return 2;
    }
    for (unsigned i = 0; i < sizeof paths / sizeof *paths; ++i) {
        if (access(paths[i], R_OK) == 0) return 3;
    }
    if (getuid() == 0) return 4;
    puts("sandbox probe passed");
    return 0;
}
