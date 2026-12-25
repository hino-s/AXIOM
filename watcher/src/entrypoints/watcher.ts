#!/usr/bin/env node

import config from "axiom-config/runtime";
import { exitOnFatal } from "../watcher/slack-app-lifecycle.ts";
import { startWatcher } from "../watcher/start-watcher.ts";

// Exits with status 1 once the Watcher gives up, even while Slack handles are still open.
void exitOnFatal(startWatcher(config));
