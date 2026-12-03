#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

if (process.argv.includes("--version")) {
  process.stdout.write("2.4.1\n");
  process.exit(0);
}

const lines = readline.createInterface({ input: process.stdin });
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "session/new") return send({ id, result: { sessionId: "fixture" } });
  if (method !== "session/prompt") return send({ id, result: {} });
  const task = params.prompt[0].text;
  send({ method: "session/update", params: { sessionId: "fixture", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Started: ${task}` },
  } } });
  if (task === "Fail") return send({ id, result: { stopReason: "fixture_failure" } });
  const timer = setInterval(() => {
    try {
      if (fs.readFileSync(".fixture-finish", "utf8") !== task) return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    clearInterval(timer);
    send({ id, result: { stopReason: "end_turn" } });
  }, 25);
});
