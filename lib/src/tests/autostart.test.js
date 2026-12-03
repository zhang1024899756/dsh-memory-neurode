import assert from "node:assert/strict";
import { createServer } from "node:http";
import net from "node:net";
import { test } from "node:test";
import { LocalServerKeeper, serverRoot } from "../autostart.js";
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function listen(server) {
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address && typeof address === "object")
                resolve(address.port);
            else
                reject(new Error("no port"));
        });
    });
}
function close(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}
/** Reserve a free port, then release it so a spawned child can take it. */
async function freePort() {
    const probe = createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
    });
    const port = await listen(probe);
    await close(probe);
    return port;
}
async function isListening(port) {
    return new Promise((resolve) => {
        const socket = net.connect({ port, host: "127.0.0.1" });
        const done = (value) => {
            socket.destroy();
            resolve(value);
        };
        socket.once("connect", () => done(true));
        socket.once("error", () => done(false));
        socket.setTimeout(500, () => done(false));
    });
}
test("serverRoot strips /v1 and trailing slashes", () => {
    assert.equal(serverRoot("http://127.0.0.1:11434/v1"), "http://127.0.0.1:11434/");
    assert.equal(serverRoot("http://127.0.0.1:11434/"), "http://127.0.0.1:11434/");
    assert.equal(serverRoot("http://localhost:8080/api/v1"), "http://localhost:8080/api");
});
test("autostart is inert for remote endpoints and missing commands", () => {
    const remote = new LocalServerKeeper({ enabled: true, command: process.execPath }, "https://api.example.com/v1");
    assert.equal(remote.configured, false);
    assert.match(remote.ignoredReason ?? "", /not loopback/);
    const noCommand = new LocalServerKeeper({ enabled: true }, "http://127.0.0.1:11434/v1");
    assert.equal(noCommand.configured, false);
    assert.match(noCommand.ignoredReason ?? "", /command is unset/);
    const off = new LocalServerKeeper({ enabled: false, command: process.execPath }, "http://127.0.0.1:1/v1");
    assert.equal(off.configured, false);
    assert.equal(off.ignoredReason, "disabled");
});
test("ensureReady reuses an already-running server without spawning", async () => {
    const server = createServer((_req, res) => {
        res.writeHead(200);
        res.end("ok");
    });
    const port = await listen(server);
    // A binary that cannot exist: reaching spawn would fail the test.
    const keeper = new LocalServerKeeper({ enabled: true, command: "definitely-not-a-real-binary-xyz" }, `http://127.0.0.1:${port}/v1`);
    try {
        assert.equal(await keeper.ensureReady(), true);
    }
    finally {
        keeper.dispose();
        await close(server);
    }
});
test("ensureReady spawns a stopped server and waits for readiness", async () => {
    const port = await freePort();
    const script = `require("node:http").createServer((q,s)=>{s.writeHead(200);s.end("ok")}).listen(${port},"127.0.0.1")`;
    const logs = [];
    const keeper = new LocalServerKeeper({
        enabled: true,
        command: process.execPath,
        args: ["-e", script],
        readyTimeoutMs: 15000,
        pollIntervalMs: 100,
        idleShutdownMs: 0,
    }, `http://127.0.0.1:${port}/v1`, (message) => logs.push(message));
    try {
        assert.equal(await keeper.ensureReady(), true);
        assert.equal(await isListening(port), true);
        assert.ok(logs.some((line) => /spawned/.test(line)), `expected a spawn line, got ${logs.join(" | ")}`);
    }
    finally {
        keeper.dispose();
    }
    // dispose() terminates the child we started.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await isListening(port)))
        await sleep(100);
    assert.equal(await isListening(port), false);
});
test("an idle spawned server is stopped again", async () => {
    const port = await freePort();
    const script = `require("node:http").createServer((q,s)=>{s.writeHead(200);s.end("ok")}).listen(${port},"127.0.0.1")`;
    const keeper = new LocalServerKeeper({
        enabled: true,
        command: process.execPath,
        args: ["-e", script],
        readyTimeoutMs: 15000,
        pollIntervalMs: 100,
        idleShutdownMs: 300,
    }, `http://127.0.0.1:${port}/v1`);
    try {
        assert.equal(await keeper.ensureReady(), true);
        keeper.touch();
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline && (await isListening(port)))
            await sleep(100);
        assert.equal(await isListening(port), false, "idle keeper should stop the server it spawned");
    }
    finally {
        keeper.dispose();
    }
});
test("invalidate lets a killed server be restarted on the next request", async () => {
    const port = await freePort();
    const script = `require("node:http").createServer((q,s)=>{s.writeHead(200);s.end("ok")}).listen(${port},"127.0.0.1")`;
    const keeper = new LocalServerKeeper({
        enabled: true,
        command: process.execPath,
        args: ["-e", script],
        readyTimeoutMs: 15000,
        pollIntervalMs: 100,
        idleShutdownMs: 0,
    }, `http://127.0.0.1:${port}/v1`);
    try {
        assert.equal(await keeper.ensureReady(), true);
        const firstPid = keeper.pid;
        assert.ok(firstPid !== null, "keeper should have spawned a process");
        process.kill(firstPid, "SIGKILL");
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && (await isListening(port)))
            await sleep(100);
        assert.equal(await isListening(port), false, "server should be dead");
        // What the embedder does after a connect failure: drop the cached "ready"
        // belief, or ensureReady would keep returning true for a dead server.
        keeper.invalidate();
        assert.equal(await keeper.ensureReady(), true);
        assert.notEqual(keeper.pid, firstPid);
        assert.equal(await isListening(port), true);
    }
    finally {
        keeper.dispose();
    }
});
test("a server that never comes up fails open within the timeout", async () => {
    const port = await freePort();
    const keeper = new LocalServerKeeper({
        enabled: true,
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        readyTimeoutMs: 1200,
        pollIntervalMs: 100,
        idleShutdownMs: 0,
    }, `http://127.0.0.1:${port}/v1`);
    try {
        assert.equal(await keeper.ensureReady(), false);
    }
    finally {
        keeper.dispose();
    }
});
