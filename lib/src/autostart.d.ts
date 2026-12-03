export interface AutostartConfig {
    /** Opt in. Nothing is ever spawned unless this is true. */
    enabled?: boolean;
    /** Absolute path to the server binary, e.g. "D:\\Ollama\\ollama.exe". */
    command?: string | null;
    /** Arguments for the binary. Defaults to ["serve"]. */
    args?: string[] | null;
    /** Extra environment for the spawned server, merged over the host's. */
    env?: Record<string, string> | null;
    /** Health path probed on the server root. Defaults to "/api/version". */
    probePath?: string | null;
    /** How long to wait for the server to answer after spawning, in ms. */
    readyTimeoutMs?: number;
    /** How long a successful probe is trusted before probing again, in ms. */
    probeTtlMs?: number;
    /** Stop a server WE spawned after this long without use, in ms. 0 = never. */
    idleShutdownMs?: number;
    /** Delay between readiness probes, in ms. */
    pollIntervalMs?: number;
}
/**
 * Quote one argument for a Windows command line, following the
 * CommandLineToArgvW rules (backslash runs before a quote are doubled).
 */
export declare function quoteWinArg(value: string): string;
/** "http://127.0.0.1:11434/v1" -> "http://127.0.0.1:11434/". */
export declare function serverRoot(baseUrl: string): string;
export declare class LocalServerKeeper {
    /** False when autostart is off, misconfigured, or the endpoint is remote. */
    readonly configured: boolean;
    /** Why autostart was ignored, when it was. */
    readonly ignoredReason: string | null;
    private readonly command;
    private readonly args;
    private readonly childEnv;
    private readonly probeUrls;
    private readonly readyTimeoutMs;
    private readonly probeTtlMs;
    private readonly idleShutdownMs;
    private readonly pollIntervalMs;
    private readonly log;
    private readyUntil;
    private lastUsedAt;
    private childPid;
    private spawning;
    private idleTimer;
    private disposed;
    constructor(config: AutostartConfig, baseUrl: string, log?: (message: string) => void);
    /**
     * Resolve the server to a usable state: trust a fresh success, probe, and
     * spawn only when the probe says nothing is listening. Concurrent callers
     * share one spawn attempt.
     */
    ensureReady(): Promise<boolean>;
    /** Record that the caller actually used the server just now. */
    touch(): void;
    /** Pid of the process we spawned, or null when we did not start one. */
    get pid(): number | null;
    /**
     * Drop a cached "ready" belief. Called when a request fails to connect:
     * the server may have died since the last probe, and the next ensureReady()
     * must be allowed to restart it instead of trusting the stale cache.
     */
    invalidate(): void;
    /** Stop the process we spawned, if any. Safe to call more than once. */
    dispose(): void;
    private markReady;
    private probe;
    private startAndWait;
    /** POSIX path: a detached child is already invisible. */
    private spawnDirect;
    /**
     * Windows path: start the server with a hidden console (SW_HIDE) so that any
     * console child it launches — llama-server, for example — inherits the
     * hidden console instead of allocating a visible one.
     */
    private spawnHiddenWindows;
    private reapIfIdle;
    private stopChild;
}
