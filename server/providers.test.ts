import assert from "node:assert/strict";
import test from "node:test";
import { isPrivateIp, parseModelJson } from "./providers.js";

test("parseModelJson accepts fenced and padded JSON", () => {
  assert.deepEqual(parseModelJson('{"a": 1}'), { a: 1 });
  assert.deepEqual(parseModelJson('```json\n{"a": 1}\n```'), { a: 1 });
  assert.deepEqual(parseModelJson('前置说明 {"a": 1} 后置说明'), { a: 1 });
});

test("parseModelJson rejects content without JSON", () => {
  assert.throws(() => parseModelJson("没有 JSON 内容"), /JSON/);
});

test("private and loopback addresses are blocked", () => {
  assert.equal(isPrivateIp("127.0.0.1"), true);
  assert.equal(isPrivateIp("10.0.0.5"), true);
  assert.equal(isPrivateIp("192.168.1.1"), true);
  assert.equal(isPrivateIp("172.16.0.1"), true);
  assert.equal(isPrivateIp("172.31.255.255"), true);
  assert.equal(isPrivateIp("169.254.169.254"), true);
  assert.equal(isPrivateIp("0.0.0.0"), true);
  assert.equal(isPrivateIp("::1"), true);
  assert.equal(isPrivateIp("localhost"), true);
  assert.equal(isPrivateIp("nas.local"), true);
  assert.equal(isPrivateIp("172.32.0.1"), false);
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("zjw.sh.gov.cn"), false);
});
