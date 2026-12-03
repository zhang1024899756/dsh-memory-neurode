/**
 * Lazy lifecycle for a LOCAL embedding server (Ollama and friends).
 *
 * The plugin deliberately installs no startup entry. The server is spawned on
 * the first semantic request that finds it down, and stopped again once nobody
 * has asked for an embedding for `idleShutdownMs`. Cold start costs one recall;
 * an idle machine keeps nothing resident.
 *
 * Every decision here is fail-open: a server that will not start, a probe that
 * times out, or a missing binary all resolve to `false`, and the caller falls
 * back to lexical recall exactly as it does for any other network failure.
 */
import { spawn } from "node:child_process";
/** Hostnames that can only ever mean "this machine". */
const LOOPBACK_HOSTS = new Set([
    "127.0.0.1",
    "localhost",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
]);
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Quote one argument for a Windows command line, following the
 * CommandLineToArgvW rules (backslash runs before a quote are doubled).
 */
export function quoteWinArg(value) {
    if (value === "")
        return '""';
    if (!/[\s"]/.test(value))
        return value;
    let out = '"';
    let backslashes = 0;
    for (const ch of value) {
        if (ch === "\\") {
            backslashes += 1;
            continue;
        }
        if (ch === '"') {
            out += "\\".repeat(backslashes * 2 + 1) + '"';
            backslashes = 0;
            continue;
        }
        out += "\\".repeat(backslashes) + ch;
        backslashes = 0;
    }
    return out + "\\".repeat(backslashes * 2) + '"';
}
/** "http://127.0.0.1:11434/v1" -> "http://127.0.0.1:11434/". */
export function serverRoot(baseUrl) {
    const url = new URL(baseUrl);
    let path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    url.pathname = path === "" ? "/" : path;
    url.search = "";
    url.hash = "";
    return url.toString();
}
function safeHostname(baseUrl) {
    try {
        return new URL(baseUrl).hostname.toLowerCase();
    }
    catch {
        return null;
    }
}
export class LocalServerKeeper {
    /** False when autostart is off, misconfigured, or the endpoint is remote. */
    configured;
    /** Why autostart was ignored, when it was. */
    ignoredReason;
    command;
    args;
    childEnv;
    probeUrls;
    readyTimeoutMs;
    probeTtlMs;
    idleShutdownMs;
    pollIntervalMs;
    log;
    readyUntil = 0;
    lastUsedAt = 0;
    childPid = null;
    spawning = null;
    idleTimer = null;
    disposed = false;
    constructor(config, baseUrl, log = () => { }) {
        this.log = log;
        this.command = String(config.command ?? "").trim();
        this.args =
            Array.isArray(config.args) && config.args.length > 0
                ? config.args.map((a) => String(a))
                : ["serve"];
        this.childEnv = { ...(config.env ?? {}) };
        this.readyTimeoutMs = Math.max(1000, config.readyTimeoutMs ?? 25000);
        this.probeTtlMs = Math.max(0, config.probeTtlMs ?? 60000);
        this.idleShutdownMs = Math.max(0, config.idleShutdownMs ?? 600000);
        this.pollIntervalMs = Math.max(50, config.pollIntervalMs ?? 300);
        const host = safeHostname(baseUrl);
        const loopback = host !== null && LOOPBACK_HOSTS.has(host);
        const probePath = String(config.probePath ?? "/api/version");
        let probeUrls = [];
        try {
            const root = serverRoot(baseUrl);
            probeUrls = [...new Set([new URL(probePath, root).toString(), root])];
        }
        catch {
            probeUrls = [];
        }
        this.probeUrls = probeUrls;
        let reason = null;
        if (!config.enabled)
            reason = "disabled";
        else if (this.command === "")
            reason = "command is unset";
        else if (!loopback)
            reason = `baseUrl ${baseUrl} is not loopback`;
        else if (probeUrls.length === 0)
            reason = `baseUrl ${baseUrl} is unparseable`;
        this.ignoredReason = reason;
        this.configured = reason === null;
        if (config.enabled && reason) {
            this.log(`autostart ignored: ${reason}`);
        }
        if (this.configured && this.idleShutdownMs > 0) {
            const period = Math.min(30000, Math.max(100, Math.trunc(this.idleShutdownMs / 2)));
            this.idleTimer = setInterval(() => this.reapIfIdle(), period);
            this.idleTimer.unref?.();
        }
    }
    /**
     * Resolve the server to a usable state: trust a fresh success, probe, and
     * spawn only when the probe says nothing is listening. Concurrent callers
     * share one spawn attempt.
     */
    async ensureReady() {
        if (!this.configured || this.disposed)
            return false;
        if (this.readyUntil > Date.now())
            return true;
        if (await this.probe()) {
            this.markReady();
            return true;
        }
        this.spawning ??= this.startAndWait().finally(() => {
            this.spawning = null;
        });
        return this.spawning;
    }
    /** Record that the caller actually used the server just now. */
    touch() {
        this.lastUsedAt = Date.now();
    }
    /** Pid of the process we spawned, or null when we did not start one. */
    get pid() {
        return this.childPid;
    }
    /**
     * Drop a cached "ready" belief. Called when a request fails to connect:
     * the server may have died since the last probe, and the next ensureReady()
     * must be allowed to restart it instead of trusting the stale cache.
     */
    invalidate() {
        this.readyUntil = 0;
    }
    /** Stop the process we spawned, if any. Safe to call more than once. */
    dispose() {
        this.disposed = true;
        if (this.idleTimer) {
            clearInterval(this.idleTimer);
            this.idleTimer = null;
        }
        this.stopChild("dispose");
    }
    markReady() {
        this.readyUntil = Date.now() + this.probeTtlMs;
        this.lastUsedAt = Date.now();
    }
    async probe() {
        for (const url of this.probeUrls) {
            try {
                const response = await fetch(url, {
                    method: "GET",
                    signal: AbortSignal.timeout(1200),
                });
                await response.text().catch(() => "");
                // 404 means the server is up but does not serve this path.
                if (response.ok || response.status === 404)
                    return true;
            }
            catch {
                // Not listening (or too slow): try the next probe URL.
            }
        }
        return false;
    }
    async startAndWait() {
        if (this.disposed)
            return false;
        try {
            // On Windows, spawn()+windowsHide gives ollama no console at all, so the
            // llama-server child it loads creates a VISIBLE console of its own. Going
            // through Start-Process -WindowStyle Hidden gives ollama a hidden console
            // that the child inherits, so the whole tree stays invisible.
            const pid = process.platform === "win32"
                ? await this.spawnHiddenWindows()
                : this.spawnDirect();
            if (pid === null) {
                this.log(`autostart: ${this.command} could not be started`);
                return false;
            }
            this.childPid = pid;
            this.log(`autostart: spawned ${this.command} ${this.args.join(" ")} (pid ${pid}, hidden)`);
        }
        catch (error) {
            this.log(`autostart: spawn failed: ${String(error)}`);
            return false;
        }
        const deadline = Date.now() + this.readyTimeoutMs;
        while (Date.now() < deadline) {
            await sleep(this.pollIntervalMs);
            if (this.disposed)
                return false;
            if (await this.probe()) {
                this.markReady();
                this.log("autostart: server ready");
                return true;
            }
        }
        this.log(`autostart: server did not answer within ${this.readyTimeoutMs}ms`);
        return false;
    }
    /** POSIX path: a detached child is already invisible. */
    spawnDirect() {
        const child = spawn(this.command, this.args, {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, ...this.childEnv },
        });
        child.unref();
        return child.pid ?? null;
    }
    /**
     * Windows path: start the server with a hidden console (SW_HIDE) so that any
     * console child it launches — llama-server, for example — inherits the
     * hidden console instead of allocating a visible one.
     */
    spawnHiddenWindows() {
        const psQuote = (value) => `'${value.replace(/'/g, "''")}'`;
        const argLine = this.args.map(quoteWinArg).join(" ");
        const script = `$ErrorActionPreference='Stop'; ` +
            `$p = Start-Process -FilePath ${psQuote(this.command)} ` +
            `-ArgumentList ${psQuote(argLine)} -WindowStyle Hidden -PassThru; ` +
            `$p.Id`;
        return new Promise((resolve) => {
            let out = "";
            const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
                env: { ...process.env, ...this.childEnv },
                windowsHide: true,
                stdio: ["ignore", "pipe", "ignore"],
            });
            const timer = setTimeout(() => {
                child.kill();
                resolve(null);
            }, 15000);
            child.stdout?.setEncoding("utf8");
            child.stdout?.on("data", (chunk) => {
                out += chunk;
            });
            child.on("error", () => {
                clearTimeout(timer);
                resolve(null);
            });
            child.on("close", () => {
                clearTimeout(timer);
                const pid = Number.parseInt(out.trim(), 10);
                resolve(Number.isFinite(pid) && pid > 0 ? pid : null);
            });
        });
    }
    reapIfIdle() {
        if (this.childPid === null || this.lastUsedAt === 0)
            return;
        if (Date.now() - this.lastUsedAt < this.idleShutdownMs)
            return;
        this.stopChild(`idle for ${Math.round(this.idleShutdownMs / 1000)}s`);
    }
    stopChild(why) {
        const pid = this.childPid;
        this.childPid = null;
        this.lastUsedAt = 0;
        this.readyUntil = 0;
        if (pid === null)
            return;
        this.log(`autostart: stopping pid ${pid} (${why})`);
        try {
            if (process.platform === "win32") {
                // A detached Windows process is not reliably reachable by child.kill,
                // and `serve` may have children of its own.
                const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                    stdio: "ignore",
                    windowsHide: true,
                    detached: true,
                });
                killer.unref();
            }
            else {
                process.kill(pid, "SIGTERM");
            }
        }
        catch (error) {
            this.log(`autostart: could not stop pid ${pid}: ${String(error)}`);
        }
    }
}
