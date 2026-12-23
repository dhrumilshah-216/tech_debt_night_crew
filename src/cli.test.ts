import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseArgs } from "./cli.js";

describe("CLI parseArgs", () => {
  it("defaults to start, generated sessionId, and 360 minutes when no arguments are given", () => {
    const res = parseArgs([]);
    assert.equal(res.command, "start");
    assert.match(res.sessionId, /^session-\d+$/);
    assert.equal(res.durationMinutes, 360);
  });

  it("parses explicit command and sessionId", () => {
    const res = parseArgs(["resume", "my-session-1"]);
    assert.equal(res.command, "resume");
    assert.equal(res.sessionId, "my-session-1");
    assert.equal(res.durationMinutes, 360);
  });

  it("parses custom --duration-minutes", () => {
    const res = parseArgs(["start", "s1", "--duration-minutes", "2"]);
    assert.equal(res.command, "start");
    assert.equal(res.sessionId, "s1");
    assert.equal(res.durationMinutes, 2);
  });

  it("throws when --duration-minutes is missing a value", () => {
    assert.throws(() => parseArgs(["start", "s1", "--duration-minutes"]), /Missing value for --duration-minutes/);
  });

  it("throws on invalid, zero, or negative duration values", () => {
    assert.throws(() => parseArgs(["start", "--duration-minutes", "abc"]), /Invalid --duration-minutes/);
    assert.throws(() => parseArgs(["start", "--duration-minutes", "0"]), /Invalid --duration-minutes/);
    assert.throws(() => parseArgs(["start", "--duration-minutes", "-5"]), /Invalid --duration-minutes/);
  });
});
