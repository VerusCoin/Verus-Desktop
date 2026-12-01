const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { format } = require("node:util");
const confFile = require("verus_bridgekeeper/confFile");
const { RPCDefault, pbaasRoot, pbaas } = require("verus_bridgekeeper/setup");
const { VETHIDHEXREVERSED } = require("verus_bridgekeeper/constants");

function configPath(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-bridgekeeper-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => home);
  const platform = os.platform();
  if (platform === "win32") {
    const originalHome = global.HOME;
    global.HOME = home;
    t.after(() => { global.HOME = originalHome; });
  }
  const id = VETHIDHEXREVERSED.VRSC;
  return path.join(home, platform === "darwin" ? "Library/Application Support" : "",
    pbaasRoot.VRSC[platform], pbaas[id][platform], id + ".conf");
}

test("first-run config is private and generated credentials stay out of logs", (t) => {
  const filename = configPath(t);
  const lines = [];
  t.mock.method(console, "log", (...args) => lines.push(format(...args)));
  assert.deepEqual(confFile.loadConfFile("VRSC"), {});
  const { rpcuser, rpcpassword } = confFile.loadConfFile("VRSC");
  assert.ok(rpcuser && rpcpassword);
  assert.equal(rpcuser, RPCDefault.VRSC.rpcuser);
  assert.equal(rpcpassword, RPCDefault.VRSC.rpcpassword);
  assert.ok(!lines.join("\n").includes(rpcuser));
  assert.ok(!lines.join("\n").includes(rpcpassword));
  if (os.platform() !== "win32") {
    assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(filename)).mode & 0o777, 0o700);
  }
});

test("reads blank credentials as blank and preserves other legacy values on update", (t) => {
  const filename = configPath(t);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const lines = [
    "# original settings", "rpcuser=", "rpcpassword=", "privatekey=empty",
    "ethnode=wss://old.example", "rpcport=8002", "custom=retain;#=this"
  ];
  fs.writeFileSync(filename, lines.join("\n") + "\n");
  const blank = confFile.loadConfFile("VRSC");
  assert.equal(blank.rpcuser, "");
  assert.equal(blank.rpcpassword, "");
  assert.equal(blank.privatekey, "");
  const existing = lines.join("\r\n").replace("rpcpassword=", "rpcpassword=a#b;c=d") + "\r\n";
  fs.writeFileSync(filename, existing);
  assert.equal(confFile.set_conf(undefined, "wss://new.example", undefined, "VRSC"), "Conf file updated");
  assert.equal(fs.readFileSync(filename, "utf8"), existing.replace("wss://old.example", "wss://new.example"));
  assert.equal(confFile.loadConfFile("VRSC").rpcpassword, "a#b;c=d");
});

test("read and replace errors leave the existing config intact", (t) => {
  const filename = configPath(t);
  confFile.loadConfFile("VRSC");
  const readFile = fs.readFileSync;
  const original = readFile(filename, "utf8");
  const denied = Object.assign(new Error("config unavailable"), { code: "EACCES" });
  const read = t.mock.method(fs, "readFileSync", (target, ...args) => {
    if (target === filename) throw denied;
    return readFile(target, ...args);
  });
  assert.throws(() => confFile.loadConfFile("VRSC"), (err) => err === denied);
  read.mock.restore();
  t.mock.method(fs, "renameSync", () => { throw denied; });
  assert.throws(() => confFile.set_conf_values("VRSC", { rpcport: 8003 }), (err) => err === denied);
  assert.equal(readFile(filename, "utf8"), original);
  assert.deepEqual(fs.readdirSync(path.dirname(filename)), [path.basename(filename)]);
});

test("only unsupported permission modes are tolerated", { skip: os.platform() === "win32" }, (t) => {
  const filename = configPath(t);
  for (const code of ["ENOTSUP", "ENOSYS", "EOPNOTSUPP"]) {
    const mock = t.mock.method(fs, "chmodSync", () => { throw Object.assign(new Error(code), { code }); });
    confFile.loadConfFile("VRSC");
    confFile.set_conf_values("VRSC", { rpcport: 8003 });
    assert.equal(confFile.loadConfFile("VRSC").rpcport, "8003");
    mock.mock.restore();
  }
  const original = fs.readFileSync(filename, "utf8");
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  t.mock.method(fs, "chmodSync", () => { throw denied; });
  assert.throws(() => confFile.loadConfFile("VRSC"), (err) => err === denied);
  assert.equal(fs.readFileSync(filename, "utf8"), original);
});
