import { App } from "@slack/bolt";

import { slackClientOptions } from "../config/slack-client-options.ts";
import type { WatcherStore } from "../persistence/store.ts";
import { handleAppMention } from "./mention-commands.ts";
import {
  registerStatusAction,
  type LinearStatusUpdater,
  type StatusTransitionEventFactory,
  type StatusTransitionHandler,
} from "./status-actions.ts";
import type { StatusSummaryContext } from "./views.ts";
import { handleThreadReply, type LinearWorkpadReplier } from "./thread-reply-handler.ts";
import {
  handleTakePrAction,
  TAKE_PR_CONFIRM_ACTION_ID,
  TAKE_PR_SERVICE_ACTION_ID,
  type TakePrOptions,
} from "./take-pr.ts";
import type { SlackCommandConfig } from "axiom-config";

export interface SlackAppOptions {
  botToken: string;
  appToken: string;
  updateLinearStatus: LinearStatusUpdater;
  createLinearWorkpadReply: LinearWorkpadReplier;
  store: WatcherStore;
  botUserId: string;
  /** From the caller's verified auth.test; with botUserId it stops Bolt's own auth.test. */
  botId: string;
  createStatusTransitionEvent?: StatusTransitionEventFactory;
  onStatusTransition?: StatusTransitionHandler;
  takePr: TakePrOptions;
  statusSummary: StatusSummaryContext;
  slackCommandsForService?: (serviceName: string) => SlackCommandConfig[];
}

export function createSlackApp({
  botToken,
  appToken,
  updateLinearStatus,
  createLinearWorkpadReply,
  store,
  botUserId,
  botId,
  createStatusTransitionEvent,
  onStatusTransition,
  takePr,
  statusSummary,
  slackCommandsForService,
}: SlackAppOptions): App {
  const app = new App({
    token: botToken,
    appToken,
    // Given both, Bolt skips the auth.test it otherwise starts from its constructor, whose
    // rejection (a Slack blip at start-up) is unhandled and crashes the process. The token was
    // already verified by the caller's own auth.test (requireSlackBotIdentity).
    botId,
    botUserId,
    socketMode: true,
    clientOptions: slackClientOptions(),
    // Bolt hands clientOptions to the Socket Mode client too unless installerOptions names its
    // own. Its reconnect path lets apps.connections.open request errors reject unhandled, so it
    // keeps the library's reconnect retries instead of the short bot-call budget.
    installerOptions: { clientOptions: {} },
  });
  registerStatusAction(
    app,
    store,
    updateLinearStatus,
    createStatusTransitionEvent,
    onStatusTransition,
  );
  app.action(TAKE_PR_SERVICE_ACTION_ID, async ({ ack }) => {
    await ack();
  });
  app.action(TAKE_PR_CONFIRM_ACTION_ID, async (args) => {
    await handleTakePrAction(args, store, takePr);
  });
  app.event("app_mention", async (args) => {
    await handleAppMention(args, store, botUserId, takePr, statusSummary, slackCommandsForService);
  });
  app.message(async (args) => {
    await handleThreadReply(
      args,
      store,
      createLinearWorkpadReply,
      botUserId,
      slackCommandsForService,
    );
  });
  return app;
}
