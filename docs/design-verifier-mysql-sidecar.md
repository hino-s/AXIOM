# Per-run MySQL for independent verification

Agenba skips database tests without `AGENBA_DB_HOST`. On 2026-12-30 the operator approved a narrow change to the verifier trust boundary. A trusted policy may give untrusted code access to one disposable MySQL server. Other policies retain `--network none`. Docker rejects this option.

`runner.mysql.image` pins the server by digest. `runner.mysql.env` maps host, optional port (3306), user, password and database to distinct uppercase candidate environment names. HOME, PATH, NO_COLOR and the NODE_ and npm_ prefixes are reserved. The report records only the image as database metadata.

Each acceptance, candidate and base run creates its own rootless Podman network with `--internal --disable-dns`. On this host (Podman 5.8, netavark), probes to the host LAN address, 10.0.2.2, host.containers.internal, GitLab ports and 1.1.1.1 returned ENETUNREACH. The verifier inspects the server IP and waits for a TCP mysqladmin ping, avoiding the socket-only initialization phase.

MySQL runs as 999:999 with a read-only root, no capabilities, no new privileges, tmpfs for data, socket and temporary files, 768 MiB memory and 256 PIDs. The same one-CPU limit applies to Node and MySQL wherever the CPU controller is available. Only the application password reaches Node. Both passwords are fresh per run. Node keeps its existing restrictions. Cleanup removes Node, MySQL and the network in order. Conmon bounds container lifetime after runner death. An abrupt kill can leave an unused network.

The candidate can modify its database, consume server CPU and memory within available limits, or slow the server enough to make verification unusable. This provides isolation between runs, not availability. Startup failures are infrastructure errors. Node test failures retain their usual verdicts.

Regression and format options are excluded. Base and candidate databases start concurrently with independent startup deadlines. Both must be ready before either Node run starts. The critical path is 120 + 90 seconds for Node, two 45-second startup budgets including network creation, and six 10-second removals, totaling 360 seconds within 620. Each server deadline covers startup plus its Node run plus 5 seconds.
