import { app, BrowserWindow, dialog, ipcMain, screen } from "electron";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { spawn, execSync } from "child_process";
import http from "http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const isDev = process.env.VITE_DEV_SERVER_URL !== undefined;
const preloadPath = isDev
    ? path.join(process.cwd(), "electron", "preload.js")
    : path.join(__dirname, "preload.js");


let windows = [];
let mainWindow = null;
let analyticsWindow = null;
let serverProcess = null;

// Timer state owned by main process
let timerInterval = null;
let timerStart = null;
let timerElapsed = 0;
// Randy, 2026-10-05: a bobbin change on a Braid is costed apart (allocated by
// yarn used), so the braid clock HOLDS while one is open. Held is not paused:
// the build stays running (isRunning, heartbeat state RUN, Pause/End live),
// the ticks keep broadcasting, but timerElapsed does not grow.
let timerHeld = false;

// --------------------
// Crash-recovery heartbeat
// --------------------
// The app cannot know when it died, so while it is alive it periodically
// persists how much the current segment has earned. timerElapsed is already
// pause-free (timer-pause freezes it), so the persisted value needs no pause
// arithmetic: a crash costs at most one interval, and always UNDER-credits.
let currentSegmentId = null;
let segmentBase = 0;          // timerElapsed at the moment this segment opened
let heartbeatTimer = null;
let heartbeatTicks = 0;
const HEARTBEAT_MS = 60_000;        // while running
const PAUSED_EVERY_N_TICKS = 5;     // while paused, write every 5th tick (5 min)

function segmentSeconds() {
    return Math.max(0, Math.round((timerElapsed - segmentBase) / 1000));
}

/** Resolves { ok, error }. It reads the body rather than just the status code
 *  because /api/heartbeat answers 200 with {success:false} when the UPDATE
 *  itself failed - which is exactly the read-only-share case we have to see. */
function postJson(pathname, body) {
    return new Promise((resolve) => {
        const payload = JSON.stringify(body);
        const req = http.request(
            { host: "localhost", port: 5000, path: pathname, method: "POST",
              headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
              timeout: 8000 },
            (res) => {
                let raw = "";
                res.on("data", (c) => (raw += c));
                res.on("end", () => {
                    let parsed = null;
                    try { parsed = JSON.parse(raw); } catch { /* not JSON */ }
                    const httpOk = res.statusCode >= 200 && res.statusCode < 300;
                    if (httpOk && parsed?.success !== false) return resolve({ ok: true, body: parsed });
                    resolve({ ok: false, error: parsed?.error || `HTTP ${res.statusCode}` });
                });
            }
        );
        // Still fire-and-forget: a heartbeat failure reports itself, but it must
        // never throw into, or block, the timer.
        req.on("error", (e) => resolve({ ok: false, error: String(e?.message || e) }));
        req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timed out" }); });
        req.write(payload);
        req.end();
    });
}

// The heartbeat is the only proof the displayed time is being recorded at all.
// When it stops landing, the operator is watching a clock that is lying to them
// - so say so instead of swallowing it. One miss is a hiccup; two in a row is a
// problem worth interrupting someone over.
let heartbeatFailures = 0;
const HEARTBEAT_FAIL_LIMIT = 2;

function setHeartbeatError(message) {
    const next = message ?? null;
    if (sharedTimerData.heartbeatError === next) return;
    sharedTimerData.heartbeatError = next;
    try {
        if (next) {
            fs.appendFileSync(path.join(app.getPath("userData"), "server.log"),
                `Heartbeat write failing (${heartbeatFailures} consecutive): ${next}\n`);
        }
    } catch { /* logging must never break the timer */ }
    broadcastNonTimer(sharedTimerData);
}

// One heartbeat at a time, in the order they were asked for. A crew change
// registers its new segment while the clock is still paused for the roll (a
// PAUSE heartbeat) and restarts the clock straight after (a RUN heartbeat).
// Sent side by side they can land in either order, and when PAUSE lands last
// the segment reads paused for up to a minute while the clock runs - RT-MCS
// then credits nothing for that stretch if it releases the build (bench,
// 2026-10-07: 9 of 28 rolls). Each write reads the state when it is actually
// sent, so the last one to land is always the current one.
let heartbeatChain = Promise.resolve(true);
function writeHeartbeat() {
    const run = heartbeatChain.then(writeHeartbeatNow, writeHeartbeatNow);
    heartbeatChain = run.catch(() => false);
    return run;
}

async function writeHeartbeatNow() {
    if (!currentSegmentId) return false;
    const segmentId = currentSegmentId;
    const out = await postJson("/api/heartbeat", {
        segmentId,
        accumSeconds: segmentSeconds(),
        state: sharedTimerData.isRunning ? "RUN" : "PAUSE",
    });
    if (out.ok) {
        heartbeatFailures = 0;
        setHeartbeatError(null);
        // Randy, 2026-10-07: "anyone can end/submit a blocking time" - RT-MCS
        // can now close this build, or roll someone off its crew, from the
        // phone or another station. The heartbeat is the first write to
        // notice: it lands but changes nothing, because the segment is no
        // longer open. Tell the page, which works out which it was (and
        // ignores it if the panel's own roll moved on in the meantime). Not
        // for a held write: a queued heartbeat has no answer yet.
        const changes = out.body?.queued ? undefined : out.body?.result?.[0]?.changes;
        if (changes === 0 && currentSegmentId === segmentId) {
            sharedTimerData.segmentLost = { segmentId, at: Date.now() };
            broadcastNonTimer(sharedTimerData);
        }
        return true;
    }
    // Not for a segment this panel has already moved on from (a reset or a
    // roll while the write was out): that failure says nothing about the
    // build being timed now, and counting it lit the banner a write early.
    if (currentSegmentId !== segmentId) return false;
    heartbeatFailures++;
    if (heartbeatFailures >= HEARTBEAT_FAIL_LIMIT) setHeartbeatError(out.error || "unknown error");
    return false;
}

function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
        heartbeatTicks++;
        // Cheap, local, and the only copy that survives a SIGKILL: the tidy
        // before-quit save never runs when the process is killed outright.
        saveSession("heartbeat");
        // A long pause does not need minute-by-minute writes to a network share,
        // but it must still refresh liveness so "paused since 3h ago and alive"
        // stays distinguishable from "died 3h ago".
        if (!sharedTimerData.isRunning && heartbeatTicks % PAUSED_EVERY_N_TICKS !== 0) return;
        writeHeartbeat();
    }, HEARTBEAT_MS);
}

function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
}

let sharedTimerData = {
    displayTimer: "00:00:00",
    activeButton: null,
    elapsedTime: 0,
    isRunning: false,
    // True while a bobbin change holds the braid clock (see timerHeld).
    timerHeld: false,
    selectedUser: null,
    pauseReason: [],
    currentSessionStart: null,
    sessions: [],
    // Set once at boot by the recovery scan; null when there is nothing to
    // recover. Detection only - no database writes happen at boot.
    recovery: null,
    // Non-null while heartbeat writes are failing repeatedly: the timer is
    // running but nothing is reaching the database.
    heartbeatError: null,
};

// --------------------
// Session state across a restart
// --------------------
// Randy, 2026-09-12: an update should put the operator back where they were -
// same builder logged in, same harness, same mode, paused. The database already
// knows what a build EARNED (heartbeat + accumSeconds); what it does not know
// is what was on screen, and that is what sends someone back through login,
// job list and harness list after every update.
//
// The clock is deliberately NOT resumed from here. Where a build is still open,
// the restore is handed to the existing recovery flow, which reads accumSeconds
// back out of the database and is the authority on time earned. This file only
// ever carries what was on screen.
const SESSION_FILE = () => path.join(app.getPath("userData"), "session-state.json");
// A shift. Older than that and putting someone back on yesterday's harness is
// more likely to be wrong than right.
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const SESSION_KEYS = [
    "selectedUser", "selectedHarn", "selectedJob", "timerMode",
    // 2026-10-19: the kit is where a build's REV comes from. Without it a restart put the operator back on the
    // harness with no REV, and every Start until a job was picked again wrote REV NULL (HYSV-20008, 2026-10-16).
    "selectedBuildKit",
    "batchMode", "batchUnits", "batchPauses", "secondaryBuilders",
    "currentBuildId", "currentSegmentId", "currentSegmentStart",
    "startTime", "endTime", "timerDone", "pauseReason",
    // Randy, 2026-10-07: an update may restart the app under a PAUSED build (the
    // updater now holds only for a running one), so the pause itself has to
    // survive the restart - see restoredPause below.
    "pauseStart",
    // A batch's crew stretches, carried past a failed write the way
    // batchPauses carries its pauses: the live build - and its
    // HARNBUILDSEGCREW rows - are already dropped by then (timingPage batchCrew).
    "batchCrew",
    // Timer:SharedSessions (2026-10-16): the packaging session timing here and
    // the checklist being filled in. Never set while the switch is off.
    "packSession", "packDraft",
    // Harness Steps (2026-10-20): a shared prebuild session picked here - the
    // harnesses its Submit writes rows on.
    "prebuildShare",
];

function saveSession(why) {
    try {
        // Nothing worth restoring before anyone has logged in.
        if (!sharedTimerData.selectedUser) return;
        const state = {};
        for (const k of SESSION_KEYS) {
            if (sharedTimerData[k] !== undefined) state[k] = sharedTimerData[k];
        }
        state.elapsedTime = timerElapsed;
        state.segmentAccumSeconds = segmentSeconds();
        fs.writeFileSync(
            SESSION_FILE(),
            JSON.stringify({ savedAt: new Date().toISOString(), why, state }, null, 2)
        );
    } catch (e) {
        console.warn(`could not save session state: ${e}`);
    }
}

/** The saved session, or null when there is none, it is unreadable, or it is stale. */
function loadSession() {
    try {
        const parsed = JSON.parse(fs.readFileSync(SESSION_FILE(), "utf8"));
        const age = Date.now() - new Date(parsed.savedAt).getTime();
        if (!Number.isFinite(age) || age < 0 || age > SESSION_MAX_AGE_MS) {
            console.log(`session state ignored (age ${Math.round(age / 60000)} min)`);
            return null;
        }
        return parsed;
    } catch {
        return null;   // absent or unreadable is the normal case
    }
}

function restoreSession(parsed) {
    const s = parsed?.state ?? {};
    for (const k of SESSION_KEYS) {
        if (s[k] !== undefined) sharedTimerData[k] = s[k];
    }
    // Never start a clock nobody pressed. Anything the build earned while the
    // app was down is not earned at all.
    sharedTimerData.isRunning = false;
    // The operator's own pause, if the app went down during one: when it began,
    // why, and on which segment. A snapshot the renderer cannot overwrite (its
    // own pauseStart starts out empty), read once by the recovery page so the
    // whole break - the restart included - becomes ONE pause row with the
    // operator's reason, instead of "Interrupted" from the last heartbeat.
    sharedTimerData.restoredPause = s.pauseStart
        ? { start: s.pauseStart, reason: s.pauseReason ?? null,
            segmentId: s.currentSegmentId ?? null, buildId: s.currentBuildId ?? null }
        : null;
    // The snapshot is the only copy: left in shared state too it would ride along
    // in every later session save even after the pause was over, and a second
    // restart would bring back a pause nobody is taking.
    sharedTimerData.pauseStart = null;
    timerElapsed = Math.max(0, Number(s.elapsedTime) || 0);
    timerStart = null;
    segmentBase = timerElapsed - Math.max(0, Number(s.segmentAccumSeconds) || 0) * 1000;
    // Aim heartbeats at the restored segment now, not only when the recovery
    // flow runs: if the boot scan cannot see the build (file server still
    // waking up) and the operator resumes from the restored screen, a running
    // clock must still write RUN - the updater's guard reads that state.
    currentSegmentId = Number(s.currentSegmentId) > 0 ? Number(s.currentSegmentId) : null;
    sharedTimerData.elapsedTime = timerElapsed;
    sharedTimerData.displayTimer = formatTime(timerElapsed);
    // Consumed: the state is live in memory now and will be written again on
    // the way out. Left on disk it would resurrect itself after an unrelated
    // restart days later.
    try { fs.unlinkSync(SESSION_FILE()); } catch { /* already gone */ }
    console.log(
        `session restored: ${sharedTimerData.selectedUser?.name ?? "?"} on ` +
        `${sharedTimerData.selectedHarn || "no harness"} (saved ${parsed.savedAt}, ${parsed.why})`
    );
    return true;
}

// --------------------
// Server management
// --------------------
function startServer() {
    const serverPath = isDev
        ? path.join(process.cwd(), "src/backend/server.ts")
        : path.join(process.resourcesPath, "dist-server/server.js");

    const workerPath = isDev
        ? path.join(process.cwd(), "src/backend/db.worker.cjs")
        : path.join(process.resourcesPath, "dist-server/db.worker.cjs");

    const configPath = isDev
        ? path.join(process.cwd(), "db-config.json")
        : path.join(app.getPath("userData"), "db-config.json");

    const betterSqlitePath = isDev
    ? path.join(process.cwd(), "node_modules/better-sqlite3")
    : path.join(process.resourcesPath, "app.asar.unpacked/node_modules/better-sqlite3");



    const command = isDev ? "npx" : "node";
    const args = isDev ? ["tsx", serverPath] : [serverPath];

    const logPath = path.join(app.getPath("userData"), "server.log");
    fs.writeFileSync(logPath,
        `serverPath: ${serverPath}\n` +
        `workerPath: ${workerPath}\n` +
        `configPath: ${configPath}\n` +
        `serverPath exists: ${fs.existsSync(serverPath)}\n` +
        `workerPath exists: ${fs.existsSync(workerPath)}\n`
    );

    serverProcess = spawn(command, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: false,
        env: { 
            ...process.env, 
            WORKER_PATH: workerPath,
            DB_CONFIG_PATH: configPath,
            BETTER_SQLITE3_PATH: betterSqlitePath
        }
    });

    // One open append stream, not appendFileSync per chunk: the server logs
    // every statement, and each synchronous open+write+close to the SD card ran
    // on this process's main thread - the same thread that routes the panel's
    // taps and sends the 1 s broadcasts (2026-11-28).
    const logStream = fs.createWriteStream(logPath, { flags: "a" });
    logStream.on("error", () => { /* a full or failing card must not take the app down */ });
    serverProcess.stderr.on("data", (data) => logStream.write(`Server error: ${data.toString()}\n`));
    serverProcess.stdout.on("data", (data) => logStream.write(`Server: ${data.toString()}\n`));
    serverProcess.on("error", (err) => logStream.write(`Failed to start server: ${err}\n`));
    serverProcess.on("exit", (code) => logStream.write(`Server exited with code ${code}\n`));
}

function killExistingServer() {
    try {
        execSync("fuser -k 5000/tcp", { stdio: "ignore" });
    } catch {
        // No existing server, that's fine
    }
}

function stopServer() {
    if (serverProcess) {
        serverProcess.kill("SIGTERM");
        setTimeout(() => {
            if (serverProcess) {
                serverProcess.kill("SIGKILL");
                serverProcess = null;
            }
        }, 2000);
        serverProcess = null;
    }
}

// --------------------
// Broadcast helpers
// --------------------
function broadcastToAll(data) {
    windows.forEach((win) => {
        if (!win.isDestroyed()) {
            win.webContents.send("shared-data-changed", data);
        }
    });
}

let broadcastDebounceTimer = null;
function broadcastNonTimer(data) {
    if (broadcastDebounceTimer) clearTimeout(broadcastDebounceTimer);
    broadcastDebounceTimer = setTimeout(() => {
        broadcastToAll(data);
    }, 100);
}

function formatTime(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(
        seconds
    ).padStart(2, "0")}`;
}

// --------------------
// Timer IPC handlers
// --------------------
ipcMain.on("timer-start", () => {
    if (timerInterval) return;
    // A hold survives this (a crew change pauses and restarts the clock in the
    // middle of a bobbin change): only closing the change releases it.
    timerStart = Date.now() - timerElapsed;
    sharedTimerData.isRunning = true;
    broadcastToAll(sharedTimerData);
    startHeartbeat();
    writeHeartbeat(); // transition: don't wait a full interval to record RUN

    function tick() {
        // Held: keep broadcasting (the page re-renders on these, the bobbin
        // clock included) but earn nothing.
        if (!timerHeld) timerElapsed = Date.now() - timerStart;
        const formatted = formatTime(timerElapsed);
        sharedTimerData.displayTimer = formatted;
        sharedTimerData.elapsedTime = timerElapsed;
        broadcastToAll(sharedTimerData);

        const drift = timerHeld ? 0 : timerElapsed % 1000;
        timerInterval = setTimeout(tick, 1000 - drift);
    }

    timerInterval = setTimeout(tick, 1000);
});

// Bobbin change hold (see timerHeld). { held: true } freezes the clock at this
// instant; { held: false } resumes it from the frozen value, so the held span
// is never earned; { held: false, undo: true } cancels a hold whose bobbin row
// could not be written, as if it never happened. Only a running clock starts a
// hold; once on, it lasts through pause/start until released, reset or restore.
ipcMain.on("timer-hold", (_event, { held, undo } = {}) => {
    if (held) {
        if (timerHeld || !sharedTimerData.isRunning || !timerInterval) return;
        timerElapsed = Date.now() - timerStart;
        timerHeld = true;
    } else {
        if (!timerHeld) return;
        timerHeld = false;
        // Undo only while the clock is still running: a pause during the hold
        // left timerStart behind, and the pause is not worked time.
        if (undo && timerInterval) timerElapsed = Date.now() - timerStart;
        else timerStart = Date.now() - timerElapsed;
    }
    sharedTimerData.displayTimer = formatTime(timerElapsed);
    sharedTimerData.elapsedTime = timerElapsed;
    // The pages extrapolate the clock between ticks while isRunning
    // (useSyncedTimer); held, they must show the frozen value instead.
    sharedTimerData.timerHeld = timerHeld;
    broadcastToAll(sharedTimerData);
    // Record the frozen (or resumed) total now, not up to a minute later.
    writeHeartbeat();
});

ipcMain.on("timer-pause", () => {
    if (timerInterval) {
        clearTimeout(timerInterval);
        timerInterval = null;
    }
    // A held clock is already frozen at the hold. The hold itself stays until
    // the change is closed - Pause, End and clock-out close it first anyway.
    sharedTimerData.isRunning = false;
    broadcastToAll(sharedTimerData);
    // Freeze the earned total on disk at the instant of the pause, so a crash
    // during a pause credits exactly the work done before it.
    writeHeartbeat();
});

ipcMain.on("timer-reset", () => {
    if (timerInterval) {
        clearTimeout(timerInterval);
        timerInterval = null;
    }
    timerElapsed = 0;
    timerStart = null;
    timerHeld = false;
    sharedTimerData.timerHeld = false;
    sharedTimerData.displayTimer = "00:00:00";
    sharedTimerData.elapsedTime = 0;
    sharedTimerData.isRunning = false;
    // Randy, 2026-09-25 (project_pi_session_restore_carryover.md, "RECURRED on
    // v1.0.24"): timer-reset used to leave the just-submitted build's ids,
    // times and timerDone=false sitting in sharedTimerData - fine while the
    // process stays up, since the next Start overwrites them, but saveSession
    // only runs on a heartbeat tick or before-quit, and before-quit does NOT
    // run when the Pi is powered off. An operator who shuts the panel down
    // seconds after Submit (routine on the floor) then restarts into a
    // session that still names the closed segment, with the clock showing
    // what it earned. Every caller of timerReset() means "this build is
    // done" - so say so here, once, instead of trusting each caller to also
    // zero these fields for itself.
    sharedTimerData.currentBuildId = 0;
    sharedTimerData.currentSegmentId = 0;
    sharedTimerData.timerDone = true;
    sharedTimerData.startTime = "";
    sharedTimerData.endTime = "";
    sharedTimerData.pauseStart = null;
    sharedTimerData.restoredPause = null;
    sharedTimerData.batchCrew = [];
    sharedTimerData.segmentLost = null;
    // A Braid bobbin change cannot outlive its build: a build ended from another
    // timer (RT-MCS closes its open change rows) would otherwise leave the next
    // build showing a held clock that is not held.
    sharedTimerData.bobbinStart = null;
    // A finished build's last pause reason must not label the next build's pause.
    sharedTimerData.pauseReason = undefined;
    broadcastToAll(sharedTimerData);
    // The build is submitted: stop heartbeating a segment that is now closed.
    stopHeartbeat();
    currentSegmentId = null;
    segmentBase = 0;
    heartbeatTicks = 0;
    heartbeatFailures = 0;
    // Nothing is being heartbeated any more, so the warning would just sit there
    // unable to clear itself. A failing submit reports itself on its own path.
    setHeartbeatError(null);
    sharedTimerData.recovery = null;
    // Written NOW, synchronously - not left for the next heartbeat tick (up to
    // 60s away) or before-quit (which a Pi shutdown skips entirely). This is
    // the actual fix for the recurrence above: the on-disk session can no
    // longer outlive the submit that closed it.
    saveSession("reset");
});

// The renderer tells main which segment is live, so heartbeats land on the
// right row. segmentBase makes the persisted value segment-local while
// timerElapsed stays build-scoped.
ipcMain.on("timer-segment", (_event, { segmentId, segmentAccumSeconds } = {}) => {
    currentSegmentId = segmentId ?? null;
    segmentBase = timerElapsed - Math.max(0, Number(segmentAccumSeconds) || 0) * 1000;
    heartbeatTicks = 0;
    if (currentSegmentId) {
        startHeartbeat();
        writeHeartbeat();
    }
});

// Restore an interrupted build: reproduce exactly the frozen state that
// timer-pause leaves behind, so the existing resume path works untouched.
ipcMain.handle("restore-timer", (_event, { elapsedMs, segmentId, segmentAccumSeconds } = {}) => {
    if (timerInterval) {
        clearTimeout(timerInterval);
        timerInterval = null;
    }
    timerElapsed = Math.max(0, Number(elapsedMs) || 0);
    timerStart = null;
    timerHeld = false;
    sharedTimerData.timerHeld = false;
    currentSegmentId = segmentId ?? null;
    segmentBase = timerElapsed - Math.max(0, Number(segmentAccumSeconds) || 0) * 1000;
    sharedTimerData.isRunning = false;
    sharedTimerData.elapsedTime = timerElapsed;
    sharedTimerData.displayTimer = formatTime(timerElapsed);
    broadcastToAll(sharedTimerData);
    startHeartbeat();
    return { ok: true };
});

// A candidate already restored into the running app is no longer something to
// offer. Without this, logging out and back in would find the same object again
// and - now that recovery is automatic - silently restore a build that may
// since have been submitted.
ipcMain.handle("get-recovery", () =>
    sharedTimerData.recovery && sharedTimerData.recovery.status !== "RESTORED"
        ? sharedTimerData.recovery
        : null
);

// Worked seconds for the CURRENT segment. The renderer needs this whenever it
// closes a segment (submit, builder change) so the stored value is exact rather
// than up to one heartbeat interval stale.
ipcMain.handle("get-segment-seconds", () => segmentSeconds());

// "Not now" - stop offering it for this session; the segment stays open and
// will be offered again next launch, because someone still has to deal with it.
ipcMain.on("dismiss-recovery", () => {
    sharedTimerData.recovery = null;
    broadcastToAll(sharedTimerData);
});

// --------------------
// Shared data IPC handlers
// --------------------
ipcMain.handle("get-shared-data", () => {
    return sharedTimerData;
});

ipcMain.handle("get-window-type", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win === mainWindow) return "main";
    if (win === analyticsWindow) return "analytics";
    return "unknown";
});

ipcMain.on("update-shared-data", (event, newData) => {
    sharedTimerData = { ...sharedTimerData, ...newData };
    broadcastNonTimer(sharedTimerData);
    // A pause starting or ending is saved at once (2026-10-07): left for the 60 s
    // heartbeat tick, a power cut just after Resume restored the OLD pause and the
    // next Resume wrote a second pause row over time already worked.
    // The reason is picked a moment after the pause starts, so it saves too.
    const has = (k) => newData && Object.prototype.hasOwnProperty.call(newData, k);
    if (has("pauseStart") || has("pauseReason")) saveSession("pause");
});

ipcMain.on("add-session", (event, sessionData) => {
    sharedTimerData.sessions.push(sessionData);
    broadcastToAll(sharedTimerData);
});

ipcMain.on("open-analytics-window", () => {
    // Only where there is a second screen to show it on (Randy, 2026-11-28).
    // On the Pi's single panel it opened behind the full-screen timer, unseen,
    // and kept a second renderer drawing its charts, pulsing indicators and
    // clock the whole shift - about half of the panel's drawing work.
    if (screen.getAllDisplays().length < 2) return;
    createAnalyticsWindow();
});

// --------------------
// Window management
// --------------------

// Randy, 2026-10-07: the panel runs the timer FULL SCREEN - no title bar, no
// taskbar - so the whole 1280x800 is the timer. Full screen, not kiosk, so it
// can still be left: the corner control (common/windowControl) leaves it, or
// closes the app through confirmClose like the title-bar X did. The panel is
// the only Linux station, so a Windows desk copy stays windowed;
// RT_TIMING_FULLSCREEN=1 / =0 forces it either way.
// The analytics window is unchanged: the panel has ONE display (DSI-2), so it
// still opens as a normal maximized window over the timer when a harness is
// picked. Leaving full screen brings the taskbar back to reach it later.
function wantFullScreen() {
    if (process.env.RT_TIMING_FULLSCREEN === "1") return true;
    if (process.env.RT_TIMING_FULLSCREEN === "0") return false;
    return process.platform === "linux";
}

// resizable:false pins the window to its 1280x720 creation size, and on the
// Windows bench (2026-10-07) that held a "full screen" window at 1280x720. The
// limit comes off before going full screen and stays off: a full-screen window
// has no edges to drag, and putting it back while the window manager is still
// restoring the window could pin it to the wrong size.
function setTimerFullScreen(win, on) {
    if (on) win.setResizable(true);
    win.setFullScreen(on);
}

function sendWindowState(win) {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("window-state-changed", { fullScreen: win.isFullScreen() });
}

ipcMain.handle("get-window-state", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return { fullScreen: !!win && !win.isDestroyed() && win.isFullScreen() };
});

// Only the timer window has the control; analytics keeps its own title bar.
ipcMain.on("set-full-screen", (event, on) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && win === mainWindow && !win.isDestroyed()) setTimerFullScreen(win, !!on);
});

function createMainWindow() {
    const displays = screen.getAllDisplays();
    const targetDisplay = displays[0];
    const { x, y } = targetDisplay.bounds;
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        x: x,
        y: y,
        autoHideMenuBar: true,
        webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
        },
        resizable: false,
        maximizable: false,
    });

    mainWindow.once("ready-to-show", () => {
        mainWindow.setPosition(x, y)
        mainWindow.maximize()
        mainWindow.show()
        // After maximize + show, so leaving full screen lands back on the
        // maximized window rather than a 1280x720 one.
        if (wantFullScreen()) setTimerFullScreen(mainWindow, true)
    })

    mainWindow.on("enter-full-screen", () => sendWindowState(mainWindow));
    mainWindow.on("leave-full-screen", () => sendWindowState(mainWindow));

    windows.push(mainWindow);

    // The title-bar X and Alt+F4 come through here, so the confirmation lives
    // on the window rather than only on a button the page used to render.
    mainWindow.on("close", (e) => {
        if (closeConfirmed) return;
        e.preventDefault();
        confirmClose(mainWindow).then((ok) => {
            if (ok && mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
        });
    });

    mainWindow.on("closed", () => {
        windows = windows.filter((w) => w !== mainWindow);
        mainWindow = null;
    });

    if (process.env.VITE_DEV_SERVER_URL) {
        mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
        mainWindow.webContents.openDevTools();
    } else {
        mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
    }

    return mainWindow;
}

function createAnalyticsWindow() {
    const displays = screen.getAllDisplays();
    const targetDisplay = displays[0];
    const { x, y } = targetDisplay.bounds;
    if (analyticsWindow && !analyticsWindow.isDestroyed()) {
        return analyticsWindow;
    }

    analyticsWindow = new BrowserWindow({
        width: 1920,
        height: 1080,
        x: x,
        y: y,
        fullscreen: false,
        autoHideMenuBar: true,
        webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
        },
        title: `Analytics Dashboard`,
    });

    analyticsWindow.once("ready-to-show", () => {
        analyticsWindow.setPosition(x, y)
        analyticsWindow.maximize()
        analyticsWindow.show()
    })

    windows.push(analyticsWindow);

    analyticsWindow.on("closed", () => {
        windows = windows.filter((w) => w !== analyticsWindow);
        analyticsWindow = null;
    });

    if (process.env.VITE_DEV_SERVER_URL) {
        analyticsWindow.loadURL(process.env.VITE_DEV_SERVER_URL + "#/analytics");
        //analyticsWindow.webContents.openDevTools();
    } else {
        analyticsWindow.loadFile(path.join(__dirname, "../dist/index.html"), {
            hash: "analytics"
    });
    }

    return analyticsWindow;
}

// --------------------
// App lifecycle
// --------------------

// --- Closing always asks -------------------------------------------------
// Randy, 2026-09-11. The panel is a touchscreen with a title-bar X a few
// millimetres from the controls, and closing mid-build ends the shift's timing
// with one stray tap. The in-app Close button is gone; this covers every
// remaining way out - the X, Alt+F4, and any quit the app asks for itself.
let closeConfirmed = false;

// Only a PERSON gets asked. Anything that shuts the app down from outside - the
// updater restarting the service, systemd stopping it, a signal - must never be
// held up by a dialog nobody is standing in front of.
//
// Found the hard way on 2026-09-11: the v1.0.16 update left the v1.0.15 process
// alive and holding a window, because its close handler put the confirmation up
// and waited. The station ran two instances of the timer at once.
function allowShutdown(why) {
    if (!closeConfirmed) console.log(`shutdown allowed without asking: ${why}`);
    closeConfirmed = true;
}

// before-quit runs BEFORE any window gets its close event, so a programmatic
// app.quit() - including the one window-all-closed does - is already waved
// through by the time the window handler looks.
app.on("before-quit", () => allowShutdown("app.quit()"));
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(sig, () => {
        allowShutdown(sig);
        app.quit();
    });
}

async function confirmClose(win) {
    if (closeConfirmed) return true;
    const mid = sharedTimerData.timerDone === false;
    const { response } = await dialog.showMessageBox(win ?? mainWindow ?? undefined, {
        type: "question",
        buttons: ["Keep timing", "Close the timer"],
        // Both default and cancel point at "Keep timing", so Escape, the window
        // manager's own close, and a mis-tap on Enter all keep the build alive.
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: "Close RT Timing?",
        message: mid ? "A build is still open on this station." : "Close the timer?",
        detail: mid
            ? "Closing now leaves it unfinished. The time it has earned is kept and the build can be picked up again when the app is reopened, but nobody can time on this panel until someone does."
            : "Nothing is being timed right now.",
    });
    if (response !== 1) return false;
    closeConfirmed = true;
    return true;
}

ipcMain.on("quit-app", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (await confirmClose(win)) app.quit();
});

function waitForServer(url, maxAttempts = 30, interval = 500) {
    return new Promise((resolve, reject) => {
        let attempts = 0;
        function attempt() {
            http.get(url, (res) => {
                resolve(); // server responded
            }).on("error", () => {
                attempts++;
                if (attempts >= maxAttempts) {
                    reject(new Error("Server did not start in time"));
                } else {
                    setTimeout(attempt, interval);
                }
            });
        }
        attempt();
    });
}

ipcMain.handle("run-updater", () => {
    if (process.platform !== "linux") {
        console.log("Updater only runs on Linux, skipping...");
        return;
    }
    spawn("lxterminal", ["-e", "npx tsx /usr/local/rt-timing-updater/updater/update.ts"], {
        detached: true,
        stdio: "ignore",
        shell: true,
        cwd: "/usr/local/rt-timing-updater/updater",
        env: {
            ...process.env,
            DISPLAY: ":0"
        }
    }).unref();
    setTimeout(() => {
        app.quit();
    }, 500);
});

/**
 * Look for a build this station left open. Runs in the main process, once per
 * launch, BEFORE any window exists - the two windows (main + analytics) both
 * mount the same React tree, so a renderer-side scan would run twice and race
 * itself. Detection only; nothing is written until the operator chooses.
 */
function scanForInterruptedBuild() {
    return new Promise((resolve) => {
        http.get({ host: "localhost", port: 5000, path: "/api/recovery/scan", timeout: 8000 }, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => {
                try {
                    const parsed = JSON.parse(body);
                    resolve(parsed?.recovery ?? null);
                } catch {
                    resolve(null);
                }
            });
        }).on("error", () => resolve(null)).on("timeout", function () { this.destroy(); resolve(null); });
    });
}

function logRecovery(where) {
    if (!sharedTimerData.recovery) return;
    fs.appendFileSync(path.join(app.getPath("userData"), "server.log"),
        `Recovery candidate (${where}): build ${sharedTimerData.recovery.buildId} ` +
        `(${sharedTimerData.recovery.harnNumber}) status ${sharedTimerData.recovery.status}\n`);
}

/**
 * Keep looking after the first scan comes back empty.
 *
 * On a site-wide power cut the Pi is routinely up before the file server is,
 * and the boot scan then finds nothing at all - the operator logs in, sees no
 * unfinished build and starts a new one over the top of it. The login screen
 * re-polls, so a candidate found late still reaches them.
 */
async function retryRecoveryScan(attempts = 10, delayMs = 15000) {
    for (let i = 0; i < attempts; i++) {
        await new Promise((r) => setTimeout(r, delayMs));
        // Once a build is live, the only open segment is that build's own. It
        // must never be offered back to the operator as something to recover.
        if (currentSegmentId || sharedTimerData.recovery) return;
        try {
            const found = await scanForInterruptedBuild();
            if (found) {
                sharedTimerData.recovery = found;
                logRecovery(`late scan, attempt ${i + 1}`);
                broadcastNonTimer(sharedTimerData);
                return;
            }
        } catch { /* best-effort */ }
    }
}

app.whenReady().then(async () => {
    killExistingServer();
    startServer();
    try {
        await waitForServer("http://localhost:5000/api/db-status");
    } catch (e) {
        const logPath = path.join(app.getPath("userData"), "server.log");
        fs.appendFileSync(logPath, `Server never became ready: ${e}\n`);
    }
    try {
        sharedTimerData.recovery = await scanForInterruptedBuild();
        logRecovery("boot");
    } catch { /* recovery is best-effort; never block startup */ }

    // Put the screen back where it was before the restart. Read BEFORE the
    // window exists so the first render already has the right user and harness
    // and nothing flashes past.
    const saved = loadSession();
    const restored = saved ? restoreSession(saved) : false;

    createMainWindow();
    if (!sharedTimerData.recovery) retryRecoveryScan();

    if (restored && sharedTimerData.selectedUser) {
        // An open build goes to the recovery screen, NOT straight to the timer:
        // that path reads accumSeconds back out of the database, which is the
        // authority on what the build earned, and it auto-resumes without a tap
        // because the builder it belongs to is already logged in. With nothing
        // open there is no build to restore, so the timer page is correct.
        // Left in shared state for the page to COLLECT, not pushed at it. A
        // "navigate-to" sent on did-finish-load arrives before React has
        // mounted and subscribed, so it lands on nobody and the panel sits on
        // the login screen with every other scrap of the session restored.
        sharedTimerData.restoreRoute = sharedTimerData.recovery ? "/recover" : "/timer";
        console.log(`session restore: the panel should open on ${sharedTimerData.restoreRoute}`);
    }
});

app.on("before-quit", async () => {
    // Last chance to record what this segment earned before the process dies,
    // and to remember what was on screen so the restart lands back on it.
    saveSession("before-quit");
    await writeHeartbeat();
    stopHeartbeat();
    stopServer();
});

app.on("window-all-closed", () => {
    stopServer();
    if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
    stopServer();
});
