import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { handleThreadReply, publishWatcherEvent, type SlackThreadReply } from "./app.ts";
import { fakeClient, reactionClient, waitFor, withStore } from "./app.test-support.ts";
import { isRecognizedMentionCommand, parseUserThreadReply } from "./thread-replies.ts";

describe("Slack thread replies", () => {
  it("checks only the first mention of this bot for a command", () => {
    const status = "<@UBOT> status axiom-self";
    assert.equal(isRecognizedMentionCommand(status), false);
    assert.equal(isRecognizedMentionCommand(status, ""), false);
    assert.equal(isRecognizedMentionCommand("<@UOTHER> status axiom-self", "UBOT"), false);
    assert.equal(isRecognizedMentionCommand(status, "UBOT"), true);
    assert.equal(isRecognizedMentionCommand(status, "UBOT", ["preview"]), true);
    assert.equal(isRecognizedMentionCommand(`<@UBOT> thanks, ${status}`, "UBOT"), false);
    assert.equal(isRecognizedMentionCommand("<@UBOT> statuses", "UBOT"), false);
    assert.equal(isRecognizedMentionCommand("<@UBOT> status", "UBOT"), true);
    assert.equal(isRecognizedMentionCommand("<@UBOT> help", "UBOT"), true);
    assert.equal(isRecognizedMentionCommand("<@UBOT> help me", "UBOT", ["help"]), false);
  });

  it("skips status commands even when the reply includes an image", () => {
    const message = {
      channel: "C123",
      thread_ts: "1.000",
      ts: "2.000",
      user: "U123",
      text: "<@UBOT> status axiom-self",
      subtype: "file_share",
      files: [
        {
          name: "screenshot.png",
          mimetype: "image/png",
          size: 2,
          url_private: "https://files.slack.com/files-pri/screenshot",
        },
      ],
    };

    assert.equal(parseUserThreadReply(message, "UBOT"), undefined);
    assert.deepEqual(parseUserThreadReply(message)?.files, message.files);
  });

  it("ignores status queries but acknowledges other replies in the same thread", async () => {
    await withStore(async (store) => {
      await publishWatcherEvent(fakeClient([]), store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      const client = fakeClient(calls);
      const args = (ts: string, text: string) => ({
        message: { channel: "C123", thread_ts: "1.000", ts, user: "U123", text },
        client,
        logger: { error: (error: unknown) => assert.fail(String(error)) },
      });
      const replies: string[] = [];
      const copy = async (_task: unknown, reply: SlackThreadReply) => {
        replies.push(reply.text);
        return true;
      };

      const commands = [
        "<@UBOT> status axiom-self",
        "<@ubot>   Status\taxiom-self",
        "<@UCOLLEAGUE> hi <@UBOT> status axiom-self",
        "<@UBOT>status\nof the deploy?",
      ];
      for (const [index, text] of commands.entries()) {
        await handleThreadReply(args(`2.00${index}`, text), store, copy, "UBOT");
      }
      const serviceCommands = () => [{ command: "preview", run: () => {} }];
      const query = args("3.000", "<@UBOT> status axiom-self");
      await handleThreadReply(query, store, copy, "UBOT", serviceCommands);

      assert.deepEqual(replies, []);
      assert.deepEqual(calls, []);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 0);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_reply_acknowledged"), 0);

      const messages = [
        "Please retry.",
        "<@UBOT> help me understand this failure",
        "<@UCOLLEAGUE> status is still blocked",
        "<@UBOT> thanks, <@UBOT> status axiom-self",
      ];
      for (const [index, text] of messages.entries()) {
        await handleThreadReply(args(`4.00${index}`, text), store, copy, "UBOT");
      }
      await handleThreadReply(args("5.000", "<@UBOT> status axiom-self"), store, copy);

      assert.deepEqual(replies, [...messages, "<@UBOT> status axiom-self"]);
      assert.deepEqual(
        calls,
        ["4.000", "4.001", "4.002", "4.003", "5.000"].map((timestamp) => ({
          method: "addReaction",
          args: { channel: "C123", name: "white_check_mark", timestamp },
        })),
      );
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 5);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_reply_acknowledged"), 5);
    });
  });

  it("copies text, image, and video replies once", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      await publishWatcherEvent(fakeClient(calls), store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const replies: Array<{ issueIdentifier: string; reply: SlackThreadReply }> = [];
      const reactions: Array<Record<string, unknown>> = [];
      const args = {
        message: {
          channel: "C123",
          thread_ts: "1.000",
          ts: "2.000",
          user: "U123",
          text: "Please cover the retry path.",
          subtype: "thread_broadcast",
        },
        client: {
          ...reactionClient(reactions),
          users: {
            async info({ user }: { user: string }) {
              if (user === "U456") {
                return { ok: true, user: { profile: { display_name: "No Avatar" } } };
              }
              if (user === "U789") {
                return { ok: true, user: { real_name: "Real Name", profile: {} } };
              }
              return {
                ok: true,
                user: {
                  profile: {
                    display_name: "Hiroppy",
                    image_72: "https://avatars.slack-edge.com/hiroppy.png",
                  },
                },
              };
            },
          },
        },
        logger: { error: (error: unknown) => assert.fail(String(error)) },
      };
      const reply = async (task: { issueIdentifier: string }, reply: SlackThreadReply) => {
        replies.push({ issueIdentifier: task.issueIdentifier, reply });
        return true;
      };

      await Promise.all([
        handleThreadReply(args, store, reply),
        handleThreadReply(args, store, reply),
      ]);
      await handleThreadReply(
        {
          ...args,
          message: {
            ...args.message,
            ts: "3.000",
            user: "U456",
            text: "Screenshot attached.",
            subtype: "file_share",
            files: [
              {
                name: "first screenshot.png",
                mimetype: "image/png",
                size: 2,
                url_private: "https://files.slack.com/files-pri/first",
                url_private_download: "https://files.slack.com/files-pri/first/download",
              },
              {
                name: "second screenshot.jpg",
                mimetype: "image/jpeg",
                size: 3,
                url_private: "https://files.slack.com/files-pri/second",
              },
            ],
          },
        },
        store,
        reply,
      );
      await handleThreadReply(
        {
          ...args,
          message: {
            ...args.message,
            ts: "5.000",
            text: "",
            subtype: "file_share",
            files: [
              {
                name: "demo.mp4",
                mimetype: "video/mp4",
                size: 5,
                url_private: "https://files.slack.com/files-pri/demo-mp4",
              },
              {
                name: "demo.mov",
                mimetype: "video/quicktime",
                size: 6,
                url_private: "https://files.slack.com/files-pri/demo-mov",
              },
              {
                name: "demo.webm",
                mimetype: "video/webm",
                size: 7,
                url_private: "https://files.slack.com/files-pri/demo-webm",
              },
            ],
          },
        },
        store,
        reply,
      );
      await handleThreadReply(
        {
          ...args,
          message: {
            ...args.message,
            ts: "4.000",
            user: "U789",
            text: "",
            subtype: "file_share",
            files: [
              {
                name: "image only.gif",
                mimetype: "image/gif",
                size: 4,
                url_private: "https://files.slack.com/files-pri/image-only",
              },
            ],
          },
        },
        store,
        reply,
      );

      assert.deepEqual(replies, [
        {
          issueIdentifier: "ENG-62",
          reply: {
            text: "Please cover the retry path.",
            files: [],
            authorName: "Hiroppy",
          },
        },
        {
          issueIdentifier: "ENG-62",
          reply: {
            text: "Screenshot attached.",
            authorName: "No Avatar",
            files: [
              {
                filename: "first screenshot.png",
                contentType: "image/png",
                downloadUrl: "https://files.slack.com/files-pri/first/download",
                size: 2,
              },
              {
                filename: "second screenshot.jpg",
                contentType: "image/jpeg",
                downloadUrl: "https://files.slack.com/files-pri/second",
                size: 3,
              },
            ],
          },
        },
        {
          issueIdentifier: "ENG-62",
          reply: {
            text: "",
            authorName: "Hiroppy",
            files: [
              {
                filename: "demo.mp4",
                contentType: "video/mp4",
                downloadUrl: "https://files.slack.com/files-pri/demo-mp4",
                size: 5,
              },
              {
                filename: "demo.mov",
                contentType: "video/quicktime",
                downloadUrl: "https://files.slack.com/files-pri/demo-mov",
                size: 6,
              },
              {
                filename: "demo.webm",
                contentType: "video/webm",
                downloadUrl: "https://files.slack.com/files-pri/demo-webm",
                size: 7,
              },
            ],
          },
        },
        {
          issueIdentifier: "ENG-62",
          reply: {
            text: "",
            authorName: "Real Name",
            files: [
              {
                filename: "image only.gif",
                contentType: "image/gif",
                downloadUrl: "https://files.slack.com/files-pri/image-only",
                size: 4,
              },
            ],
          },
        },
      ]);
      assert.deepEqual(reactions, [
        { channel: "C123", name: "white_check_mark", timestamp: "2.000" },
        { channel: "C123", name: "white_check_mark", timestamp: "3.000" },
        { channel: "C123", name: "white_check_mark", timestamp: "5.000" },
        { channel: "C123", name: "white_check_mark", timestamp: "4.000" },
      ]);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 4);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_reply_acknowledged"), 4);
    });
  });

  it("falls back to the Slack user ID when profile lookup fails", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      await publishWatcherEvent(fakeClient(calls), store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const replies: SlackThreadReply[] = [];
      const errors: unknown[] = [];

      await handleThreadReply(
        {
          message: {
            channel: "C123",
            thread_ts: "1.000",
            ts: "2.000",
            user: "U123",
            text: "Please retry.",
          },
          client: {
            ...reactionClient([]),
            users: {
              async info() {
                throw new Error("Slack unavailable");
              },
            },
          },
          logger: { error: (error: unknown) => errors.push(error) },
        },
        store,
        async (_task, reply) => {
          replies.push(reply);
          return true;
        },
      );

      assert.deepEqual(replies, [
        {
          text: "Please retry.",
          files: [],
          authorName: "U123",
        },
      ]);
      assert.equal(errors.length, 1);
      assert.match(String(errors[0]), /Failed to resolve Slack display name for U123/);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 1);
    });
  });

  it("preserves the order of concurrent replies in the same thread", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      await publishWatcherEvent(fakeClient(calls), store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      let releaseFirst!: () => void;
      const firstReply = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstPending = true;
      const replies: string[] = [];
      const reply = async (_task: unknown, reply: { text: string }) => {
        if (reply.text === "second") assert.equal(firstPending, false);
        replies.push(reply.text);
        if (reply.text === "first") await firstReply;
        return true;
      };
      const args = (ts: string, text: string) => ({
        message: {
          channel: "C123",
          thread_ts: "1.000",
          ts,
          user: "U123",
          text,
        },
        client: reactionClient([]),
        logger: { error: (error: unknown) => assert.fail(String(error)) },
      });

      const first = handleThreadReply(args("2.000", "first"), store, reply);
      await waitFor(() => replies.length === 1);
      const second = handleThreadReply(args("3.000", "second"), store, reply);

      firstPending = false;
      releaseFirst();
      await Promise.all([first, second]);

      assert.deepEqual(replies, ["first", "second"]);
    });
  });

  it("ignores non-user, empty, and unrelated thread messages", async () => {
    await withStore(async (store) => {
      const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
      await publishWatcherEvent(fakeClient(calls), store, "C123", {
        type: "started",
        service: "service-a",
        issueIdentifier: "ENG-62",
        state: "In Progress",
      });
      const messages = [
        { channel: "C123", thread_ts: "1.000", ts: "2.000", user: "U123", text: " " },
        {
          channel: "C123",
          thread_ts: "1.000",
          ts: "2.500",
          user: "U123",
          text: "",
          subtype: "file_share",
          files: [
            {
              name: "notes.pdf",
              mimetype: "application/pdf",
              size: 10,
              url_private: "https://files.slack.com/files-pri/notes",
            },
          ],
        },
        {
          channel: "C123",
          thread_ts: "1.000",
          ts: "2.750",
          user: "U123",
          text: "",
          subtype: "file_share",
          files: [
            {
              name: "script.svg",
              mimetype: "image/svg+xml",
              size: 100,
              url_private: "https://files.slack.com/files-pri/script",
            },
          ],
        },
        {
          channel: "C123",
          thread_ts: "1.000",
          ts: "3.000",
          user: "U123",
          text: "edited",
          subtype: "message_changed",
        },
        {
          channel: "C123",
          thread_ts: "1.000",
          ts: "4.000",
          user: "U123",
          text: "bot",
          bot_id: "B123",
        },
        {
          channel: "C123",
          thread_ts: "999.000",
          ts: "5.000",
          user: "U123",
          text: "unrelated",
        },
        { channel: "C123", ts: "6.000", user: "U123", text: "top-level" },
      ];
      let replyCount = 0;

      for (const message of messages) {
        await handleThreadReply(
          {
            message,
            client: reactionClient([]),
            logger: { error: (error) => assert.fail(String(error)) },
          },
          store,
          async () => {
            replyCount += 1;
            return true;
          },
        );
      }

      assert.equal(replyCount, 0);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 0);
    });
  });
});

describe("Slack thread reply attachment notices", () => {
  const log = {
    name: "build.log",
    mimetype: "text/plain",
    size: 10,
    url_private: "https://files.slack.com/log",
  };
  const pdf = {
    name: "spec.pdf",
    mimetype: "application/pdf",
    size: 20,
    url_private: "https://files.slack.com/pdf",
  };
  const image = {
    name: "screen.png",
    mimetype: "image/png",
    size: 30,
    url_private: "https://files.slack.com/image",
  };

  function notice(names: string) {
    return {
      channel: "C123",
      thread_ts: "1.000",
      text: `[error] The reply was copied to Linear, but these attachments were not: ${names}. Only GIF, JPEG, PNG, and WebP images and MP4, QuickTime, and WebM videos can be copied.`,
    };
  }

  async function startThread(store: Parameters<typeof handleThreadReply>[1]) {
    await publishWatcherEvent(fakeClient([]), store, "C123", {
      type: "started",
      service: "service-a",
      issueIdentifier: "ENG-62",
      state: "In Progress",
    });
    const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const client = fakeClient(calls) as Parameters<typeof handleThreadReply>[0]["client"];
    const errors: unknown[] = [];
    const logger = { error: (error: unknown) => errors.push(error) };
    const copies: Array<{ reply: SlackThreadReply; key: string }> = [];
    const send = (ts: string, text: string, files?: unknown, result: boolean | Error = true) =>
      handleThreadReply(
        {
          message: {
            channel: "C123",
            thread_ts: "1.000",
            ts,
            user: "U123",
            text,
            ...(files === undefined ? {} : { subtype: "file_share", files }),
          },
          client,
          logger,
        },
        store,
        async (_task, reply, key) => {
          copies.push({ reply, key });
          if (result instanceof Error) throw result;
          return result;
        },
        "UBOT",
      );
    const argsFor = (method: string) =>
      calls.filter((call) => call.method === method).map((call) => call.args);
    const posts = () => argsFor("postMessage");
    const reactions = () => argsFor("addReaction").map((args) => args.timestamp);
    return { send, client, copies, errors, calls, posts, reactions };
  }

  it("lists skipped files once and acknowledges the copied text", async () => {
    await withStore(async (store) => {
      const { send, copies, posts, reactions, errors } = await startThread(store);
      await send("2.000", "Logs attached.", [log, pdf]);

      assert.deepEqual(copies, [
        { reply: { text: "Logs attached.", authorName: "U123", files: [] }, key: "C123:2.000" },
      ]);
      assert.deepEqual(reactions(), ["2.000"]);
      assert.deepEqual(posts(), [notice("build.log, spec.pdf")]);
      assert.deepEqual(errors, []);
    });
  });

  it("copies a valid image and lists unsupported and malformed files in order", async () => {
    await withStore(async (store) => {
      const { send, copies, posts } = await startThread(store);
      const broken = { ...image, name: "broken.png", size: 1.5 };
      await send("2.000", "", [pdf, image, broken, log]);

      assert.equal(copies.length, 1);
      assert.deepEqual(copies[0].reply.files, [
        {
          filename: "screen.png",
          contentType: "image/png",
          downloadUrl: image.url_private,
          size: 30,
        },
      ]);
      assert.deepEqual(posts(), [notice("spec.pdf, broken.png, build.log")]);
    });
  });

  it("escapes Slack mentions and preserves whitespace, duplicates and unnamed files", async () => {
    await withStore(async (store) => {
      const { send, posts } = await startThread(store);
      await send("2.000", "Logs", [{ ...log, name: " <!channel> & <@U999>.txt " }]);
      await send("3.000", "Files", [{}, { name: "   " }, { name: 0 }, { name: "" }]);
      await send("4.000", "More", [null, log, "skip", image, { ...image, size: -1 }, log]);

      assert.deepEqual(posts(), [
        notice(" &lt;!channel&gt; &amp; &lt;@U999&gt;.txt "),
        notice("(unnamed file), (unnamed file), (unnamed file), (unnamed file)"),
        notice("build.log, screen.png, build.log"),
      ]);
    });
  });

  it("only reports skipped files for newly recorded copies", async () => {
    await withStore(async (store) => {
      const { send, copies, posts, reactions, errors } = await startThread(store);
      const copyError = new Error("Linear unavailable");
      const recordError = new Error("Database unavailable");
      await send("2.000", "Copied.", [pdf]);
      await send("3.000", "Missing Workpad", [pdf], false);
      await send("4.000", "Copy failed", [pdf], copyError);
      await send("5.000", "<@UBOT> status", [pdf]);
      await send("6.000", "", [pdf]);
      const addEvent = store.addEvent.bind(store);
      store.addEvent = (event) => {
        if (event.type === "workpad_replied") throw recordError;
        return addEvent(event);
      };
      await send("7.000", "Recording failed", [pdf]);

      assert.deepEqual(
        copies.map(({ key }) => key),
        ["C123:2.000", "C123:3.000", "C123:4.000", "C123:7.000"],
      );
      assert.deepEqual(
        posts().map(({ text }) => text),
        [
          notice("spec.pdf").text,
          "[error] Failed to copy the reply to Linear. Reason: The destination Workpad could not be found in Linear.",
          "[error] Failed to copy the reply to Linear. Reason: An error occurred while copying the reply to Linear.",
          "[error] The reply was copied to Linear, but the result could not be recorded.",
        ],
      );
      assert.deepEqual(errors, [copyError, recordError]);
      assert.deepEqual(reactions(), ["2.000"]);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 1);
    });
  });

  it("does not repeat a notice on redelivery", async () => {
    await withStore(async (store) => {
      const { send, copies, posts, reactions } = await startThread(store);
      await send("2.000", "Logs attached.", [log]);
      await send("2.000", "Logs attached.", [log]);

      assert.equal(copies.length, 1);
      assert.deepEqual(posts(), [notice("build.log")]);
      assert.deepEqual(reactions(), ["2.000"]);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 1);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_reply_acknowledged"), 1);
    });
  });

  it("only reacts when there are no skipped file objects", async () => {
    await withStore(async (store) => {
      const { send, calls, copies, errors } = await startThread(store);
      await send("3.000", "Text only");
      await send("4.000", "", [image]);
      await send("5.000", "Empty list", []);
      await send("6.000", "Not an array", pdf);
      await send("7.000", "Not objects", [null, "file", 42, false]);

      assert.equal(copies.length, 5);
      assert.deepEqual(errors, []);
      assert.deepEqual(
        calls,
        ["3.000", "4.000", "5.000", "6.000", "7.000"].map((timestamp) => ({
          method: "addReaction",
          args: { channel: "C123", name: "white_check_mark", timestamp },
        })),
      );
    });
  });

  it("logs a failed notice once and still acknowledges the copied reply", async () => {
    await withStore(async (store) => {
      const { send, client, copies, posts, reactions, errors } = await startThread(store);
      const failure = new Error("Slack unavailable");
      assert.ok(client.chat);
      const postMessage = client.chat.postMessage;
      client.chat.postMessage = async (args) => {
        await postMessage(args);
        throw failure;
      };
      await send("2.000", "Logs attached.", [pdf]);

      assert.equal(copies.length, 1);
      assert.deepEqual(posts(), [notice("spec.pdf")]);
      assert.equal(errors.length, 1);
      assert.equal(errors[0], failure);
      assert.deepEqual(reactions(), ["2.000"]);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_replied"), 1);
      assert.equal(store.countEvents("service-a:ENG-62", "workpad_reply_acknowledged"), 1);
    });
  });
});
