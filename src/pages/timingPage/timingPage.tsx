import "./timingPage.css";
import { useState, useEffect, useRef, useCallback } from "react";
import SettingsButton from "../../common/buttons/settingsButton/settingsButton";
import TimerButton from "../../common/buttons/timerButton/timerButton";
import { useNavigate } from "react-router-dom";
import { useSharedState } from "../../hooks/useSharedState";
import ChooseHarnessButton from "../../common/buttons/chooseHarnessButton/chooseHarnessButton";
import useTimes, { type LoggedTime } from "../../hooks/useTimes";
import { useBuildKit } from "../../hooks/useBuildKit";
import ChooseKitButton from "../../common/buttons/chooseKitButton/chooseKitButton";
import TimerModeDropdown from "../../common/timerModeDropdown/timerModeDropdown";
import SecondOperator from "../../common/secondOperator/secondOperator";
import PrimaryOperator from "../../common/primaryOperator/primaryOperator";
import TimeSetupButton from "../../common/buttons/timeSetupButton/timeSetupButton";
import TimeTeardownButton from "../../common/buttons/timeTeardownButton/timeTeardownButton";
import TimeBuildButton from "../../common/buttons/timeBuildButton/timeBuildButton";
import type { PauseReason } from "../../assets/types/pauseReasonType";
import type { User } from "../../assets/types/UserType";
import { useSyncedTimer } from "../../hooks/useSyncedTimer";
import RTLogo from "../../components/RTLogo/RTLogo";
import { writeDistributedTimes, parseTimestamp, unitsPastOrder } from "../../assets/timeDistribution";
import {
    describeBlockingTime,
    describeHeld,
    describeOpenElsewhere,
    describeRelease,
    describeRunning,
    findOpenAll,
    findOpenElsewhere,
    isOnePlaceRefusal,
    sinceText,
    readBuilder,
    readLiveBuild,
    readRecordedCrew,
    resolveCrewStretches,
    type CrewStretch,
    type OpenElsewhere,
} from "../../assets/crewSlices";
import { fetchHarnProgress } from "../../hooks/useJobs";
import { checkSegmentStatus, clearCarryoverClock, isSegmentStale } from "../../assets/carryoverGuard";
import { carryoverBridge } from "../../common/carryoverLock/carryoverLock";
import { sqlFor } from "../../assets/dbEngine";
import { timerFeatures, useTimerFeatures } from "../../hooks/useTimerFeatures";
import { PACKAGING_MODE, timerModes } from "../../common/timerModeDropdown/timerModeDropdown";
import { COUNTED_STEP_MODES, PREBUILD_MODE, STEP_DONE_MODES, type PrebuildShare } from "../../hooks/useHarnSteps";
import PackagingSession, {
    expandPackUnits,
    readPackOfBuild,
    type PackDraft,
    type PackSession,
} from "../../common/packagingSession/packagingSession";

/** "Build", "Final Test" - the mode list's own words. */
const modeName = (id: number) => timerModes.find((m) => m.id === id)?.label.replace("Timer Mode: ", "") ?? `Mode ${id}`;

/** Must match the seeded reason name in the backend migration. */
const CLOCKED_OUT_REASON = "Clocked out (QuickBooks)";

/** Station commands (HPP schema 0057 mstimercmd): how often an open build asks
 *  for one. RT-MCS gives each command 60 s to be claimed. */
const STATION_CMD_POLL_MS = 3_000;
/** Before 0057 is on the database the backend says "unavailable": ask rarely. */
const STATION_CMD_IDLE_MS = 60_000;
/** One command for this panel, as /api/remote/pending hands it over. */
type StationCommand = {
    cmdId: number;
    buildId: number;
    segmentId: number | null;
    action: "pause" | "resume" | "end" | "submit";
    reasonId: number | null;
    reasonName: string | null;
    payload: string;
    byBuilderId: number;
    via: string;
};

/** What became of this panel's live build (TimingPage reconcileLiveBuild). */
type LiveState = "open" | "adopted" | "ended" | "idle" | "missing" | "unknown";

/** Writes still in flight, kept across mounts of this page. It unmounts on
 *  every pause-reason detour, and a roll or a build/start that finishes after
 *  that must still hold off the next mount's crew check - otherwise two rolls
 *  race for one segment, or a crew change made during a slow Start is lost.
 *  A Submit or a reconcile in flight is shared the same way. */
const inFlight: {
    roll: boolean;
    /** End or Pause pressed while a roll was out: it must not restart the clock. */
    stoppedDuringRoll: boolean;
    start: boolean;
    submit: boolean;
    reconcile: Promise<LiveState> | null;
} = {
    roll: false,
    stoppedDuringRoll: false,
    start: false,
    submit: false,
    reconcile: null,
};

// Same define vite.config.ts sets for analyticsPage.tsx - one build-time
// constant, not a second hard-coded version number.
declare const __APP_VERSION__: string;

type timingPageProps = {
    activeButton: "start" | "pause" | "end" | "submit" | null;
    setActiveButton: (value: "start" | "pause" | "end" | "submit" | null) => void;
    err: string;
    setErr: (value: string) => void;
    pauseStart: string | null;
    setPauseStart: React.Dispatch<React.SetStateAction<string | null>>;
};

function TimingPage({
    activeButton,
    setActiveButton,
    err,
    setErr,
    pauseStart,
    setPauseStart,
}: timingPageProps) {
    const { buildKit, fetchKit } = useBuildKit();
    const [dbSuccess, setDbSuccess] = useState("Submit");
    const [harnBuilt, setHarnBuilt] = useState(0);
    const [harnTotal, setHarnTotal] = useState(0);
    const [isRunning, setIsRunning] = useSharedState<boolean>("isRunning", false);
    const [timerDone, setTimerDone, timerDoneLoaded] = useSharedState<boolean>("timerDone", true);
    // Set by the main process when heartbeats stop landing: the clock is
    // counting but nothing is being written.
    const [heartbeatError] = useSharedState<string | null>("heartbeatError", null);
    const displayTimer = useSyncedTimer();
    const [startTime, setStartTime] = useSharedState<string>("startTime", "");
    const [endTime, setEndTime] = useSharedState<string>("endTime", "");
    const [selectedHarn, , selectedHarnLoaded] = useSharedState<string>("selectedHarn", "");
    const [disableButtons, setDisabledButtons] = useState<boolean>(false);
    const [disableSubmit, setDisableSubmit] = useState<boolean>(true);
    const [refreshTrigger, setRefreshTrigger] = useSharedState<number>("refreshTrigger", 0);
    const [currentBuildId, setCurrentBuildId] = useSharedState<number | boolean>(
        "currentBuildId",
        0
    );
    const [selectedUser, _setSelectedUser, selectedUserLoaded] = useSharedState<User | undefined>(
        "selectedUser",
        undefined
    );
    const [sharedPauseReason, _setSharedPauseReason] = useSharedState<PauseReason | undefined>(
        "pauseReason",
        undefined
    );
    const [secondaryBuilders, setSecondaryBuilders, crewLoaded] = useSharedState<{Id: Number, name: string}[]>("secondaryBuilders", [])
    const [timerMode, _setTimerMode, timerModeLoaded] = useSharedState<{header: string, id: number}>("timerMode", {header: "Timing Build", id: 1})
    const [, setCurrentSegmentStart] = useSharedState<string>("currentSegmentStart", "");
    // The segment rows are what carry the time; targeting them by id (rather
    // than by "whichever one is open") is what makes recovery and multi-segment
    // builds safe to close.
    const [currentSegmentId, setCurrentSegmentId] = useSharedState<number>("currentSegmentId", 0);
    // Batch mode: one timed window covers `batchUnits` physical units of the PN
    // (e.g. stripping every cable for all harnesses at once). It opens a live
    // build at Start like any other timer, so heartbeats, crash recovery and
    // the one-place-at-a-time rule all see it; Submit drops that build and
    // slices the window across the units.
    //
    // Shared state, not page state: this page unmounts on every trip to the
    // pause-reason screen, and on 2026-09-09 a batch Final Test came back from
    // one with the flag silently off - the crew-change roll and the Submit then
    // both aimed at the previous build's closed segment and nothing was written.
    const [batchMode, setBatchMode] = useSharedState<boolean>("batchMode", false);
    const [batchUnits, setBatchUnits] = useSharedState<number>("batchUnits", 1);
    const [batchPauses, setBatchPauses] = useSharedState<{ start: string; end: string; reasonId: string | undefined }[]>(
        "batchPauses",
        []
    );
    // Randy, 2026-10-07: a batch's crew stretches - who was on each segment
    // of the live build (assets/crewSlices.ts) - carried past a failed write
    // the way batchPauses carries its pauses: the live build, and its
    // HARNBUILDSEGCREW rows, are already dropped by then. Written straight to
    // main: nothing here renders it and every reader takes main's copy.
    const setBatchCrew = (stretches: CrewStretch[]) => window.electron.updateSharedData({ batchCrew: stretches });
    // Set by main when a heartbeat finds this panel's segment no longer open
    // (an RT-MCS release from the phone or another station) - see
    // reconcileLiveBuild.
    const [segmentLost] = useSharedState<{ segmentId: number; at: number } | null>("segmentLost", null);
    // The ONE PLACE refusal's way out (Randy, 2026-10-07: "anyone can
    // end/submit a blocking time"): the person blocked, the build blocking
    // them, and what to do once it is released. Two taps, like the carryover
    // Discard - it ends someone else's time.
    const [releaseOffer, setReleaseOffer] = useState<{ blocked: OpenElsewhere; next: string } | null>(null);
    const [confirmingRelease, setConfirmingRelease] = useState(false);
    const { writeTime, fetchTimes, countOnRev } = useTimes();
    const nav = useNavigate();
    // Randy 2026-10-16 (docs/TIMER-PAUSE-PACKAGING-EDIT-DESIGN.md in HPP): all
    // off unless this station switches them on - see useTimerFeatures.
    const features = useTimerFeatures();
    // Timer:SharedSessions packaging: the checklist being filled in before
    // Start, and the session running now. Shared, like batchMode, because this
    // page remounts on every pause detour.
    const [packDraft, setPackDraft] = useSharedState<PackDraft | null>("packDraft", null);
    const [packSession, setPackSession] = useSharedState<PackSession | null>("packSession", null);
    const [packPickerOpen, setPackPickerOpen] = useState(false);
    const packing = features.sharedSessions && timerMode.id === PACKAGING_MODE;
    // Harness Steps (Randy 2026-10-20): a shared prebuild session, picked on
    // the mode list - one timed prebuild for every harness in the group, and
    // Submit writes each of them its units with the time split evenly, the
    // way a packaging session splits across its part numbers. Only while
    // Prebuild is the mode and the harness it was picked on is on screen.
    const [prebuildShare] = useSharedState<PrebuildShare | null>("prebuildShare", null);
    const sharedPrebuild =
        timerMode.id === PREBUILD_MODE && !!prebuildShare && prebuildShare.harn === selectedHarn && prebuildShare.members.length >= 2
            ? prebuildShare
            : null;
    /** The harness the live build is on: a packaging session's first checked one. */
    const liveHarn = packSession?.pns?.[0]?.pn || selectedHarn;
    // Timer:PausedFree: "Leave it paused?" before a Start that leaves one waiting.
    const [pausedWarn, setPausedWarn] = useState<{ text: string; resolve: (go: boolean) => void } | null>(null);
    const askPausedWarn = (text: string) => new Promise<boolean>((resolve) => setPausedWarn({ text, resolve }));
    function answerPausedWarn(go: boolean) {
        pausedWarn?.resolve(go);
        setPausedWarn(null);
    }

    // Straight off the kit - no effect, no state. The scheduled quantity is
    // already in hand the moment the kit is. Moved above the batch-default
    // effect below (2026-09-25) because Setup/Teardown's forced batch count
    // needs it at defaulting time.
    const unitsTotal = Number(
        buildKit?.harnesses.find((h) => h.partNum === selectedHarn)?.buildNumber ?? 0
    );

    // Randy's rule (2026-09-09): every timing operation other than Build defaults
    // to batch - setup, teardown, final test and the rest are normally done for
    // every unit at once, a Build is one harness. Applied when the MODE changes
    // (and once when the page first sees it), only while idle, so a deliberate
    // un-tick survives until the next mode change, and a mode change mid-run
    // cannot flip a timer that already has rows.
    //
    // Setup (2) and Teardown (3) go further (Randy, 2026-09-25): they are
    // ALWAYS batch, never a per-unit timer, and default their unit count to
    // the harness's full scheduled quantity - the same number "Harness x of y"
    // is built from - rather than whatever batchUnits was left at by a
    // different mode.
    const SETUP_MODE = 2;
    const TEARDOWN_MODE = 3;
    const alwaysBatchMode = (id: number) => id === SETUP_MODE || id === TEARDOWN_MODE;
    const batchDefaultedForMode = useRef<number | null>(null);
    useEffect(() => {
        if (!timerModeLoaded || !timerDoneLoaded) return;
        if (batchDefaultedForMode.current === timerMode.id) return;
        batchDefaultedForMode.current = timerMode.id;
        if (timerDone) {
            setBatchMode(timerMode.id !== 1);
            if (alwaysBatchMode(timerMode.id) && unitsTotal > 0) setBatchUnits(unitsTotal);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [timerMode.id, timerModeLoaded, timerDoneLoaded, timerDone, unitsTotal]);

    // The toggle in the JSX below is also `disabled` in Setup/Teardown, which
    // covers a deliberate tap - this effect is the backstop for anything else
    // that could leave batchMode false there (a stale session restore, a
    // future caller). Debounced and read from a ref rather than reacting to
    // `batchMode` directly, for the same reason the crew-change check below
    // is: every broadcast from main (a 1s tick, any updateSharedData) rewrites
    // every shared key with main's snapshot at send time, so the render right
    // after our OWN setBatchMode(true) can still show a stale `false` for a
    // moment - deciding off THAT render is what flickered the checkbox.
    // Read-only while a build is in progress: forcing it mid-run would fight a
    // batch that already has rows.
    const forcedBatchLatest = useRef({ modeId: timerMode.id, batchMode, timerDone });
    forcedBatchLatest.current = { modeId: timerMode.id, batchMode, timerDone };
    const forcedBatchTimer = useRef<number | null>(null);
    useEffect(() => {
        if (!timerModeLoaded || !timerDoneLoaded) return;
        if (forcedBatchTimer.current) window.clearTimeout(forcedBatchTimer.current);
        forcedBatchTimer.current = window.setTimeout(() => {
            forcedBatchTimer.current = null;
            const L = forcedBatchLatest.current;
            if (!L.timerDone) return;
            if (alwaysBatchMode(L.modeId) && !L.batchMode) setBatchMode(true);
        }, 400);
        return () => {
            if (forcedBatchTimer.current) window.clearTimeout(forcedBatchTimer.current);
        };
    }, [timerMode.id, batchMode, timerDone, timerModeLoaded, timerDoneLoaded]);

    const timesFetched = useRef(false);
    const lastSelectedHarn = useRef("");

    // --- Where this harness is in its run -------------------------------
    // Randy, 2026-09-12: show "Harness x of y" on the timing screen. Same two
    // numbers the harness list uses, deliberately: the scheduled quantity from
    // the kit (the Master Schedule figure) and the built count from
    // fetchHarnProgress. Sourcing it any other way would let the two screens
    // disagree about the same harness. Kept apart from harnBuilt/harnTotal,
    // which count time ROWS for the current mode and drive "ALL BUILT" on the
    // submit button.
    const [unitsBuilt, setUnitsBuilt] = useState<number | null>(null);
    const [selectedJob] = useSharedState<{ phkid?: number | null; rev?: number } | null>("selectedJob", null);

    /**
     * The REV a new build goes in under (2026-10-19). The kit is normally loaded when the job is picked; if it is
     * missing (a restart before 2.0.1 did not bring it back) it is reloaded from the selected job. Null = no job is
     * known: the caller refuses to start rather than write a build no count can see.
     */
    async function kitRevNow(): Promise<number | null> {
        if (Number(buildKit?.REV) > 0) return Number(buildKit?.REV);
        const jobRev = Number(selectedJob?.rev);
        if (!(jobRev > 0)) return null;
        try {
            const kit = await fetchKit(jobRev, selectedJob?.phkid ?? null);
            return Number(kit?.REV) > 0 ? Number(kit?.REV) : null;
        } catch {
            return null;
        }
    }

    // Depends on the kit's REV, NOT the kit object: useBuildKit hands back a new
    // object on every render, so an effect keyed on it re-ran forever, each pass
    // cancelling a progress query that is slow enough to matter and never
    // settling on an answer.
    const kitRev = buildKit?.REV;
    const jobKitId = selectedJob?.phkid ?? null;
    useEffect(() => {
        if (kitRev == null || !selectedHarn) {
            setUnitsBuilt(null);
            return;
        }
        let cancelled = false;
        fetchHarnProgress(kitRev, jobKitId)
            .then((m) => {
                if (!cancelled) setUnitsBuilt(m.get(selectedHarn)?.built ?? 0);
            })
            .catch(() => {
                // A count we cannot read is left blank rather than shown as 0,
                // which would read as "none built" on a harness half finished.
                if (!cancelled) setUnitsBuilt(null);
            });
        return () => {
            cancelled = true;
        };
        // refreshTrigger: submitting a unit has to move the number on.
    }, [kitRev, jobKitId, selectedHarn, refreshTrigger]);

    /** "Harness 3 of 10" while there is one to build, "All 10 built" at the end. */
    const unitsLabel = (() => {
        if (unitsBuilt === null || unitsTotal <= 0) return null;
        if (unitsBuilt >= unitsTotal) return `All ${unitsTotal} built`;
        return `Harness ${unitsBuilt + 1} of ${unitsTotal}`;
    })();

    // --- Crew change: roll the live segment ---------------------------------
    // Shared state is not a clean event stream. Every broadcast from the main
    // process (each timer tick included) rewrites every key with main's snapshot
    // at send time, so for a few milliseconds after any local change the page
    // renders OLD values again - old roster, old timerDone, old segment ids.
    // Deciding on the render in which something changed is what produced
    // phantom rolls against segments that were already closed, and the roster
    // itself arrives a moment after mount as a placeholder-to-real transition
    // (this page remounts on every trip to the pause-reason screen). So: on any
    // change, wait for the values to settle, then decide from the LATEST ones.
    //
    // The primary builder is watched here too, not in an effect of its own: a
    // handover to whoever was the second operator changes BOTH at once, and two
    // effects would race to roll the same segment. One settle window coalesces
    // them into a single roll.
    const primaryId = Number(selectedUser?.Id ?? 0);
    const latest = useRef({ secondaryBuilders, primaryId, selectedUser, timerDone, batchMode, isRunning, currentBuildId, currentSegmentId });
    latest.current = { secondaryBuilders, primaryId, selectedUser, timerDone, batchMode, isRunning, currentBuildId, currentSegmentId };
    const isFirstRender = useRef(true);
    const prevSecondaryBuilders = useRef(secondaryBuilders);
    const prevPrimaryId = useRef(primaryId);
    // The whole builder object, not just the id: a refused handover puts it
    // back on screen (handleBuilderChange), and the handover control and the
    // login both expect the full row.
    const prevSelectedUser = useRef(selectedUser);
    const crewCheck = useRef<number | null>(null);
    const CREW_SETTLE_MS = 400;

    // handleBuilderChange - close the live segment and open its replacement in
    // ONE transaction. Between those two writes the build has no open segment,
    // and RtMcs's timer sweep reads that as a finished build and proposes
    // consuming inventory for it.
    //
    // The clock is left exactly as it was found. This used to pause and then
    // unconditionally restart it, so a crew change made during a pause set the
    // build running again with Pause still lit (2026-09-09).
    async function handleBuilderChange(
        L: typeof latest.current,
        handover: boolean,
        before: { secondaryBuilders: typeof secondaryBuilders; selectedUser: typeof selectedUser }
    ) {
        if (!L.currentBuildId || !L.currentSegmentId) {
            setErr(
                handover
                    ? "This timer has no open segment on record, so the handover is not saved yet. " +
                          "The builder on screen is the one this time will be recorded against."
                    : "This timer has no open segment on record, so the crew change is not saved yet. " +
                          "Both operators will be recorded when this time is submitted."
            );
            return;
        }

        const wasRunning = L.isRunning;
        if (wasRunning) {
            window.electron.timerPause();
            setIsRunning(false);
        }

        inFlight.roll = true;
        inFlight.stoppedDuringRoll = false;
        // Set when the build turns out to have been ended from elsewhere: the
        // clock has been cleared, and must not be started again below.
        let keepStopped = false;
        try {
            // Randy, 2026-09-25: nobody is the builder AND the second operator
            // on the same segment - that bills one pair of hands as two. The
            // picker (secondOperator.tsx) already excludes the CURRENT primary
            // from its candidate list, but L.primaryId here is the primary
            // AFTER this roll (a handover has already moved selectedUser by
            // the time this effect fires), so this filter is what stops a
            // handover target who was already loaded as second operator from
            // riding along as their own second operator too.
            // Timer:PausedFree (Randy 2026-10-16): handing a PAUSED build to
            // someone who was not on it is a takeover - Caleb paused it and
            // went packaging, Joe carries on. As on the phone: the old crew
            // stops with it (Joe adds people back), the old primary keeps every
            // second he worked and is off the build, and MSTIMERRELEASE gets a
            // TAKEOVER row (his notice). Handing it to someone already on it,
            // or any handover while running, is the ordinary handover.
            const f = await timerFeatures();
            const shared = f.pausedFree && handover && !wasRunning ? await window.electron.getSharedData() : null;
            const fromUser = before.selectedUser;
            const takeover =
                !!shared?.pauseStart &&
                !!fromUser &&
                Number(fromUser.Id) !== L.primaryId &&
                !before.secondaryBuilders.some((b) => Number(b.Id) === L.primaryId);
            const rollSecondaryIds = takeover
                ? []
                : L.secondaryBuilders.map((b) => Number(b.Id)).filter((id) => id !== L.primaryId);
            const rolled = await postApi("/api/build/segment-roll", {
                buildId: L.currentBuildId,
                segmentId: L.currentSegmentId,
                accumSeconds: await window.electron.getSegmentSeconds(),
                numberOfBuilders: rollSecondaryIds.length + 1,
                secondaryBuilderIds: rollSecondaryIds,
                // Only on a handover. Sent on every roll it would be harmless
                // today, but it is the one field that rewrites who owns the
                // build, so it travels only when that is what happened.
                builderId: handover ? L.primaryId : undefined,
                // Read by the backend only with Timer:PausedFree on: a roll
                // made with the clock stopped opens its segment stopped.
                running: wasRunning,
                takeover: takeover
                    ? {
                          fromBuilderId: Number(fromUser!.Id),
                          workedSeconds: Math.round(Number(shared?.elapsedTime ?? 0) / 1000),
                          harn: liveHarn,
                      }
                    : undefined,
            });
            // Main first, directly: the setters below only reach main from
            // inside a React state update, which never runs if the page left
            // (the pause detour) while this roll was in flight - leaving
            // shared state naming the segment this roll just closed.
            window.electron.updateSharedData({ currentSegmentId: rolled.segmentId, currentSegmentStart: rolled.startTime });
            setCurrentSegmentStart(rolled.startTime);
            setCurrentSegmentId(rolled.segmentId);
            window.electron.timerSegment({ segmentId: rolled.segmentId, segmentAccumSeconds: 0 });
            if (takeover) await finishTakeover(fromUser!, String(shared!.pauseStart), rolled?.audited !== false);
        } catch (e: any) {
            // Randy, 2026-10-07: the roll did not happen, so neither did the
            // change - put the screen back to what the database holds. Left
            // as it was, the badge said "2ND OPERATOR ... recording 2x time"
            // for someone the database refused (RT-MCS's ONE PLACE AT A TIME:
            // they were open on the phone timer), and a batch Submit then
            // wrote them as crew on every unit while their phone build was
            // still running - billed twice.
            const tried = [
                ...L.secondaryBuilders
                    .map((b) => Number(b.Id))
                    .filter((id) => !before.secondaryBuilders.some((b) => Number(b.Id) === id)),
                ...(handover ? [L.primaryId] : []),
            ];
            const refusedHere = isOnePlaceRefusal(e)
                ? await findOpenElsewhere(tried, Number(L.currentBuildId)).catch(() => [])
                : [];
            if (refusedHere.length) {
                await restoreRecordedCrew(Number(L.currentBuildId), handover, before);
                const who = refusedHere.map(describeOpenElsewhere).join("; ");
                setErr(
                    handover
                        ? `NOT handed over - ${who}. One place at a time: finish it there first.`
                        : `NOT added as 2nd operator - ${who}. One place at a time: finish it there first.`
                );
                offerRelease(refusedHere[0], handover ? "Hand the build over again." : `Add ${refusedHere[0].name} again.`);
            } else {
                // Not refused for a person: most likely the segment is no
                // longer open here - RT-MCS ended this build, or rolled someone
                // off it, from the phone or another station.
                const state = await reconcileLiveBuild();
                if (state === "ended" || state === "idle") {
                    keepStopped = true;
                } else if (state === "adopted") {
                    setErr(
                        `The ${handover ? "handover" : "builder change"} was not recorded - the crew was changed ` +
                            "from another timer a moment ago. The builders on screen are what is recorded now; make the change again if it is still needed."
                    );
                } else {
                    const putBack = await restoreRecordedCrew(Number(L.currentBuildId), handover, before);
                    setErr(
                        `Could not record the ${handover ? "handover" : "builder change"}: ${e?.message ?? e}` +
                            (putBack ? " - the builders on screen are back to what is recorded." : "")
                    );
                }
            }
        } finally {
            inFlight.roll = false;
            // Only start again what is still there to time: while this roll
            // was out, the build may have been ended from another timer, or
            // End/Submit pressed - a restart then runs a clock with no build
            // behind it, and its next Submit records a build nobody worked.
            if (wasRunning && !keepStopped && !inFlight.stoppedDuringRoll) {
                const now = await window.electron.getSharedData();
                if (now?.timerDone === false && Number(now?.currentSegmentId ?? 0) > 0 && !now?.isRunning) {
                    window.electron.timerStart();
                    setIsRunning(true);
                }
            }
        }
    }

    /** After a roll that did not happen: put the roster - and on a handover
     *  the builder - back to what the database holds for this build (its open
     *  segment's builder and its SECONDARYBUILDERS), or to what was on screen
     *  before the change when that cannot be read. The restored values are
     *  marked as already seen first, so putting them back is not itself taken
     *  for a crew change and rolled.
     *
     *  Left alone when the build has no open segment any more (stale ids):
     *  there is nothing live to go back to, the time goes on record as a new
     *  build at Submit, and that build's Start puts every person on screen
     *  through the database's one-place check again. Returns whether the
     *  screen was put back. */
    async function restoreRecordedCrew(
        buildId: number,
        handover: boolean,
        before: { secondaryBuilders: typeof secondaryBuilders; selectedUser: typeof selectedUser }
    ): Promise<boolean> {
        const recorded = await readRecordedCrew(buildId).catch(() => null);
        if (recorded && !recorded.live) return false;
        const crew = recorded ? recorded.crew : before.secondaryBuilders;
        let user: typeof selectedUser = undefined;
        if (handover) {
            user = before.selectedUser;
            if (recorded?.primaryId && recorded.primaryId !== Number(user?.Id ?? 0)) {
                user = (await readBuilder(recorded.primaryId).catch(() => null)) ?? user;
            }
        }
        prevSecondaryBuilders.current = crew;
        if (user) {
            prevPrimaryId.current = Number(user.Id);
            prevSelectedUser.current = user;
        }
        // Main first, directly: the setters below only reach main from inside
        // a React state update, which never runs if this page unmounted while
        // the roll was in flight (the pause detour).
        window.electron.updateSharedData(user ? { secondaryBuilders: crew, selectedUser: user } : { secondaryBuilders: crew });
        if (user) _setSelectedUser(user);
        setSecondaryBuilders(crew);
        return true;
    }

    // --- Timer:PausedFree (Randy 2026-10-16) --------------------------------
    // One RUNNING build per person, any number paused. The V2 triggers let a
    // Start through past a paused build; these are the checks around them, to
    // the RT-MCS phone timer's rules (FloorTimer.cs FloorWarnPaused,
    // FloorResume, TakeoverCore).

    /** After a takeover's roll: the old primary's pause so far goes on record
     *  as HIS pause row, and the new primary's own wait starts now (written at
     *  Resume as usual). The old crew is off the build, so off the screen. Never
     *  throws: the roll itself already happened. */
    async function finishTakeover(from: User, pausedAt: string, audited: boolean) {
        const now = formatTimestamp(new Date().toISOString());
        const reason = (await window.electron.getSharedData())?.pauseReason as PauseReason | undefined;
        if (reason?.Id) {
            try {
                await execWrite(
                    "INSERT INTO HARNBUILDTIMES (buildId, startTime, endTime, harnNumber, REV, builderId, timeTypeId, pauseReasonId) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                    [latest.current.currentBuildId, pausedAt, now, liveHarn, buildKit?.REV, from.Id, 4, reason.Id],
                    { kind: "pause row" }
                );
                setPauseStart(now);
            } catch (e: any) {
                // Left as one pause: the next Resume writes it, under the new primary.
                console.warn("takeover: the old primary's pause row was not written:", e?.message ?? e);
            }
        }
        prevSecondaryBuilders.current = [];
        window.electron.updateSharedData({ secondaryBuilders: [] });
        setSecondaryBuilders([]);
        const who = latest.current.selectedUser?.name ?? "You";
        setErr(
            `${who} took over ${from.name}'s ${liveHarn} (paused since ${sinceText(pausedAt)}). Press Resume to carry on.` +
                (audited ? "" : " (RT-MCS did not record the takeover notice.)")
        );
    }

    /** Roll the live build now, with the clock stopped, to this crew - Resume
     *  taking someone off who is timing elsewhere. The crew check is told it
     *  has seen this roster, so it does not roll it again. */
    async function rollCrewNow(keep: { Id: Number; name: string }[]): Promise<boolean> {
        const L = latest.current;
        if (inFlight.roll) {
            setErr("A crew change is still being saved - press Resume again in a moment.");
            return false;
        }
        inFlight.roll = true;
        try {
            const ids = keep.map((b) => Number(b.Id)).filter((id) => id !== L.primaryId);
            const rolled = await postApi("/api/build/segment-roll", {
                buildId: L.currentBuildId,
                segmentId: L.currentSegmentId,
                accumSeconds: await window.electron.getSegmentSeconds(),
                numberOfBuilders: ids.length + 1,
                secondaryBuilderIds: ids,
                running: false,
            });
            prevSecondaryBuilders.current = keep;
            window.electron.updateSharedData({
                currentSegmentId: rolled.segmentId,
                currentSegmentStart: rolled.startTime,
                secondaryBuilders: keep,
            });
            setCurrentSegmentStart(rolled.startTime);
            setCurrentSegmentId(rolled.segmentId);
            setSecondaryBuilders(keep);
            window.electron.timerSegment({ segmentId: rolled.segmentId, segmentAccumSeconds: 0 });
            return true;
        } catch (e: any) {
            setErr(`Not resumed - could not take them off this build: ${e?.message ?? e}`);
            return false;
        } finally {
            inFlight.roll = false;
        }
    }

    /** Before a new Start: the paused builds it leaves waiting, for the starter
     *  and everyone starting with them. Asks; false = Cancel. A RUNNING build
     *  elsewhere is left to the database, whose refusal already says who. */
    async function warnHeldBuilds(): Promise<boolean> {
        const me = Number(selectedUser?.Id ?? 0);
        const crewIds = secondaryBuilders.map((b) => Number(b.Id)).filter((id) => id !== me);
        const open = await findOpenAll([me, ...crewIds], 0).catch(() => []);
        if (!open.length || open.some((o) => !o.paused)) return true;
        const lines = open.map((o) => describeHeld(o, me, modeName));
        return askPausedWarn(`${lines.join(" ")} It stays paused while this one is timed.`);
    }

    /** Before a Resume (an UPDATE no insert trigger sees, refused by RT-MCS's
     *  RESUME_V2 trigger otherwise): the builder must not be running another
     *  build, and a crew member who is gets taken off this one first. Returns
     *  whether to go on, and the line to show when someone was taken off. */
    async function checkResumePeople(): Promise<{ go: boolean; note: string }> {
        const L = latest.current;
        const buildId = Number(L.currentBuildId) || 0;
        if (!buildId || !(Number(L.currentSegmentId) > 0)) return { go: true, note: "" };
        const me = L.primaryId;
        const crew = L.secondaryBuilders.map((b) => Number(b.Id)).filter((id) => id !== me);
        const open = await findOpenAll([me, ...crew], buildId).catch(() => null);
        if (!open) return { go: true, note: "" };
        const mine = open.find((o) => o.builderId === me && !o.paused);
        if (mine) {
            setErr(`${describeRunning(mine, me, modeName)} - pause or end it first.`);
            return { go: false, note: "" };
        }
        const busy = new Set(open.filter((o) => !o.paused && o.builderId !== me).map((o) => o.builderId));
        if (!busy.size) return { go: true, note: "" };
        const keep = L.secondaryBuilders.filter((b) => !busy.has(Number(b.Id)));
        const gone = L.secondaryBuilders.filter((b) => busy.has(Number(b.Id))).map((b) => b.name);
        if (!(await rollCrewNow(keep))) return { go: false, note: "" };
        return { go: true, note: `${gone.join(", ")} ${gone.length === 1 ? "is" : "are"} timing something else - taken off this build` };
    }

    // --- The live build, changed from somewhere else ------------------------
    // Randy, 2026-10-07: "anyone can end/submit a blocking time". RT-MCS can
    // now end this panel's build, or roll someone off its crew, from the phone
    // timer or another station. Whatever notices first - a heartbeat that
    // changes nothing, a Submit or Resume finding the segment closed, a roll
    // refused because it is - asks here what became of the build, and the
    // answer is acted on in one place:
    //   adopted: the build goes on in a newer segment RT-MCS opened for this
    //            station - point the clock at it and show the crew it has now;
    //   ended:   every segment is closed - stop and clear the clock and say who
    //            ended it. NEVER record it as a new build: that would be a
    //            second copy of time RT-MCS already submitted.
    // "missing" (the rows are gone) and "unknown" (no answer) are left to the
    // caller's existing handling.
    // One answer at a time: a second asker (a heartbeat-lost event and a
    // Submit, say) waits for the first one's answer instead of acting on half
    // of it - "unknown" used to send it off clearing a clock whose build was
    // still open. "idle" = nothing live on this panel any more (already dealt
    // with): nothing to do.
    function reconcileLiveBuild(): Promise<LiveState> {
        if (inFlight.reconcile) return inFlight.reconcile;
        const run = reconcileOnce().finally(() => {
            inFlight.reconcile = null;
        });
        inFlight.reconcile = run;
        return run;
    }
    async function reconcileOnce(): Promise<LiveState> {
        const fresh = await window.electron.getSharedData();
        const buildId = Number(fresh?.currentBuildId || 0);
        const segmentId = Number(fresh?.currentSegmentId || 0);
        if (fresh?.timerDone !== false || !(segmentId > 0)) return "idle";
        const state = await readLiveBuild(buildId, segmentId).catch(() => ({ kind: "unknown" as const }));
        if (state.kind === "open" || state.kind === "missing" || state.kind === "unknown") {
            return state.kind;
        }
        if (state.kind === "adopt") {
            // Everything main has counted since this segment's base, less
            // what RT-MCS credited the segment it closed, belongs to the
            // one it opened.
            const live = Number(await window.electron.getSegmentSeconds()) || 0;
            const carried = Math.max(0, live - state.closedAccum);
            window.electron.updateSharedData({
                currentSegmentId: state.segmentId,
                currentSegmentStart: state.startTime,
            });
            setCurrentSegmentId(state.segmentId);
            setCurrentSegmentStart(state.startTime);
            window.electron.timerSegment({ segmentId: state.segmentId, segmentAccumSeconds: carried });
            const recorded = await readRecordedCrew(buildId).catch(() => null);
            if (recorded && recorded.live) {
                let user = latest.current.selectedUser;
                if (recorded.primaryId && recorded.primaryId !== Number(user?.Id ?? 0)) {
                    user = (await readBuilder(recorded.primaryId).catch(() => null)) ?? user;
                }
                // Seen first, so taking the database's crew is not itself
                // read as a crew change and rolled.
                prevSecondaryBuilders.current = recorded.crew;
                if (user) {
                    prevPrimaryId.current = Number(user.Id);
                    prevSelectedUser.current = user;
                }
                window.electron.updateSharedData(
                    user ? { secondaryBuilders: recorded.crew, selectedUser: user } : { secondaryBuilders: recorded.crew }
                );
                if (user) _setSelectedUser(user);
                setSecondaryBuilders(recorded.crew);
            }
            setErr(
                state.release
                    ? `The crew was changed ${describeRelease(state.release)}` +
                          (state.release.whoName ? ` - ${state.release.whoName} is no longer on this build.` : ".")
                    : "The crew of this build was changed from another timer."
            );
            return "adopted";
        }
        const harn = state.harnNumber || selectedHarn;
        const at = /(\d{2}:\d{2}:\d{2})\s*$/.exec(state.endTime)?.[1];
        // Main's own count, not this render's clock: right after a restart the
        // page can still be showing 00:00:00 when this runs.
        const secs = Math.max(0, Math.floor(Number(fresh?.elapsedTime ?? 0) / 1000));
        const p2 = (n: number) => String(n).padStart(2, "0");
        const shown = `${p2(Math.floor(secs / 3600))}:${p2(Math.floor((secs % 3600) / 60))}:${p2(secs % 60)}`;
        clearCarryoverClock(
            state.release
                ? `${shown} on ${harn}: this build was ended ${describeRelease(state.release)} - the clock has been cleared.`
                : `${shown} on ${harn} was already submitted${at ? ` at ${at}` : ""} - the clock has been cleared.`
        );
        setPauseStart(null);
        setActiveButton(null);
        // The operation is over, so the pairing is too - as at a Submit.
        releaseSecondOperator("build ended elsewhere");
        return "ended";
    }

    /** A stale check found this panel's segment closed: find out what became
     *  of the build (reconcileLiveBuild adopts or ends it). "missing" - the
     *  rows are gone - clears as before. "unknown" clears NOTHING: a closed
     *  segment alone does not prove the build is over, and wiping the clock
     *  could strand a build RT-MCS left open, still blocking its people. */
    async function settleClosedSegment(message: string): Promise<LiveState> {
        const state = await reconcileLiveBuild();
        if (state === "missing") {
            clearCarryoverClock(message);
            setPauseStart(null);
            setActiveButton(null);
        } else if (state === "unknown") {
            setErr("Could not check this build against the database - nothing was cleared. Try again in a moment.");
        }
        return state;
    }

    // A heartbeat landed on a segment that is no longer open (main.js).
    useEffect(() => {
        if (!segmentLost?.segmentId || !timerDoneLoaded) return;
        if (Number(segmentLost.segmentId) !== Number(latest.current.currentSegmentId)) return;
        void reconcileLiveBuild().then(() => window.electron.updateSharedData({ segmentLost: null }));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [segmentLost?.at, timerDoneLoaded, currentSegmentId]);

    function offerRelease(blocked: OpenElsewhere, next: string) {
        if (!(blocked.buildId > 0)) return;
        setConfirmingRelease(false);
        setReleaseOffer({ blocked, next });
    }

    /** First tap arms it, the second asks RT-MCS to end the blocking time. */
    const releasing = useRef(false);
    const releaseArmedAt = useRef(0);
    async function releaseBlocking() {
        const offer = releaseOffer;
        if (!offer || releasing.current) return;
        if (!confirmingRelease) {
            releaseArmedAt.current = performance.now();
            setConfirmingRelease(true);
            return;
        }
        // A double-tap is one press, not a confirmation: it ends someone
        // else's time, so the second tap has to be a second decision.
        if (performance.now() - releaseArmedAt.current < 400) return;
        releasing.current = true;
        setConfirmingRelease(false);
        try {
            const released = await postApi("/api/timer/release", {
                builderId: offer.blocked.builderId,
                buildId: offer.blocked.buildId,
                byBuilderId: Number(selectedUser?.Id ?? 0) || undefined,
            });
            setReleaseOffer(null);
            setErr(`${released?.message || `Done: ${describeBlockingTime(offer.blocked)}`}. ${offer.next}`);
        } catch (e: any) {
            setErr(`"${describeBlockingTime(offer.blocked)}" did not go through: ${e?.message ?? e}`);
        } finally {
            releasing.current = false;
        }
    }

    // The offer belongs to the refusal it came with: once the message on
    // screen is about something else, it goes.
    useEffect(() => {
        if (releaseOffer && !String(err ?? "").includes(releaseOffer.blocked.name)) {
            setReleaseOffer(null);
            setConfirmingRelease(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [err]);

    useEffect(() => {
        // selectedUserLoaded as well as crewLoaded: the logged-in builder
        // arrives over IPC a moment after mount, and the undefined placeholder
        // before it would read as a handover away from nobody.
        if (!crewLoaded || !selectedUserLoaded) return;
        if (crewCheck.current) window.clearTimeout(crewCheck.current);
        crewCheck.current = window.setTimeout(function check() {
            crewCheck.current = null;
            const L = latest.current;
            const crew = (list: { Id: Number; name: string }[]) =>
                list.map((b) => Number(b.Id)).sort((a, b) => a - b).join(",");
            const track = () => {
                prevSecondaryBuilders.current = L.secondaryBuilders;
                prevPrimaryId.current = L.primaryId;
                prevSelectedUser.current = L.selectedUser;
            };

            if (isFirstRender.current) {
                isFirstRender.current = false;
                track();
                // A remount mid-build (the pause detour) can come back holding
                // a 2nd-operator change made just before the page left, whose
                // settle timer died with it: the badge would then show someone
                // the database never recorded. Compare the crew with what the
                // database holds and, where it differs, make that the
                // baseline, so the check below rolls the difference. The
                // crew only, never the builder: a different login resuming a
                // recovered build is not a handover, and only the handover
                // control may hand a build over.
                if (!L.timerDone && Number(L.currentBuildId) > 0 && Number(L.currentSegmentId) > 0 && !inFlight.roll) {
                    void readRecordedCrew(Number(L.currentBuildId))
                        .then((rec) => {
                            if (!rec || !rec.live || inFlight.roll) return;
                            const now = latest.current;
                            const dbCrew = rec.crew
                                .map((b) => b.Id)
                                .filter((id) => id !== now.primaryId)
                                .sort((a, b) => a - b)
                                .join(",");
                            if (dbCrew === crew(now.secondaryBuilders)) return;
                            prevSecondaryBuilders.current = rec.crew;
                            if (crewCheck.current) window.clearTimeout(crewCheck.current);
                            crewCheck.current = window.setTimeout(check, 0);
                        })
                        .catch(() => undefined);
                }
                return;
            }
            // Idle: nothing to roll, but keep following the roster. Otherwise
            // the release at Submit is never seen, and the next Start on this
            // same page reads the stale roster as a crew change. The same goes
            // for the primary - logging in as someone else between builds is
            // not a handover.
            if (L.timerDone) {
                track();
                return;
            }
            // Compared by identity, not by count: swapping one second operator
            // for another is still a crew change, and a count check would miss
            // it and bill the rest of the segment to the person who left.
            const crewChanged = crew(L.secondaryBuilders) !== crew(prevSecondaryBuilders.current);
            // A handover to whoever was the second operator drops them from the
            // roster in the same breath, so both of these fire at once and the
            // roll below records the new pairing and the new owner together.
            const handover = L.primaryId > 0 && L.primaryId !== prevPrimaryId.current;
            if (!crewChanged && !handover) return;
            if (inFlight.roll) {
                crewCheck.current = window.setTimeout(check, CREW_SETTLE_MS);
                return;
            }
            // A Start whose write is still out has no build to roll yet. Wait
            // for its ids - the same change is seen again once they land -
            // rather than marking it handled now and losing it (a slow RtMcs
            // used to drop a 2nd operator added in that second).
            if (!L.currentBuildId && inFlight.start) {
                crewCheck.current = window.setTimeout(check, CREW_SETTLE_MS);
                return;
            }
            // What the screen held before this change - a refused roll puts
            // it back (restoreRecordedCrew) if the database cannot be read.
            const before = {
                secondaryBuilders: prevSecondaryBuilders.current,
                selectedUser: prevSelectedUser.current,
            };
            // Marked as handled before the attempt, success or not: a failed
            // roll is reported once, not retried on every later render.
            track();

            // A batch whose Start could not be recorded has no build to roll -
            // Submit writes whatever roster is on screen then. Once a batch has
            // its live build it rolls like any other, so the database knows who
            // is on it and refuses a second operator who is already timing
            // somewhere else (the RT-MCS phone timer, or another station).
            if (L.batchMode && !L.currentBuildId) return;
            void handleBuilderChange(L, handover, before);
        }, CREW_SETTLE_MS);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [crewLoaded, selectedUserLoaded, secondaryBuilders, primaryId, currentBuildId, currentSegmentId, timerDone, batchMode, isRunning]);

    useEffect(() => () => { if (crewCheck.current) window.clearTimeout(crewCheck.current); }, []);

    // --- item 1: never resume/resubmit a build the database already closed ---
    // Randy, 2026-09-25 (project_pi_session_restore_carryover.md, "RECURRED on
    // v1.0.24"): a restored session can point this page at a segment the
    // database already closed - the previous submit's OWN segment, still
    // named in shared state because timer-reset used to leave those ids in
    // place until the next Start (see electron/main.js's timer-reset for the
    // fix on that side). Checked once per mount, which also covers every
    // return from the pause-reason detour since this page remounts on that
    // trip, not literally only at app boot.
    //
    // Debounced and read from `latest` for the same reason the crew-change
    // check above is: useSharedState hands back a placeholder before main's
    // real snapshot lands, and deciding on that first render would misread a
    // perfectly good restored build as having no segment at all.
    const staleBootChecked = useRef(false);
    const staleBootRetried = useRef(false);
    useEffect(() => {
        if (!timerDoneLoaded || !crewLoaded || !selectedUserLoaded) return;
        if (staleBootChecked.current) return;
        const t = window.setTimeout(async () => {
            staleBootChecked.current = true;
            const L = latest.current;
            if (L.timerDone || !(L.currentSegmentId > 0)) return;
            const result = await checkSegmentStatus(L.currentSegmentId, displayTimer, timerMode.id);
            if (isSegmentStale(result.status)) {
                // finding [2] (roll race): re-read the freshest id before
                // clearing - a crew-change roll could have closed L's id and
                // opened a new one while this query was in flight.
                const fresh = await window.electron.getSharedData();
                if (Number(fresh?.currentSegmentId ?? 0) === L.currentSegmentId) {
                    // An RT-MCS release (phone or another station) closes a
                    // segment too: the build may go on in a newer one, or have
                    // been ended by someone else - settleClosedSegment says which.
                    if (result.status === "closed") {
                        await settleClosedSegment(result.message ?? "");
                    } else {
                        clearCarryoverClock(result.message);
                        setPauseStart(null);
                        setActiveButton(null);
                    }
                }
            } else if (result.status === "unknown" && !staleBootRetried.current) {
                // The backend was not reachable yet - a fresh boot regularly
                // beats the file server up. Try once more instead of trusting
                // a build that could not actually be checked.
                staleBootRetried.current = true;
                window.setTimeout(async () => {
                    const L2 = latest.current;
                    if (L2.timerDone || !(L2.currentSegmentId > 0)) return;
                    const retry = await checkSegmentStatus(L2.currentSegmentId, displayTimer, timerMode.id);
                    if (isSegmentStale(retry.status)) {
                        const fresh2 = await window.electron.getSharedData();
                        if (Number(fresh2?.currentSegmentId ?? 0) === L2.currentSegmentId) {
                            if (retry.status === "closed") {
                                await settleClosedSegment(retry.message ?? "");
                            } else {
                                clearCarryoverClock(retry.message);
                                setPauseStart(null);
                                setActiveButton(null);
                            }
                        }
                    }
                }, 8000);
            }
        }, CREW_SETTLE_MS);
        return () => window.clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [timerDoneLoaded, crewLoaded, selectedUserLoaded]);

    // The carryover lock guard (carryoverLock.tsx) clears a stale clock from
    // pages other than this one (e.g. the App.tsx setHarn backstop, reached
    // from /choose-harn) and has no "page's own message area" to write to, so
    // it drops its notice into shared state instead. Relayed into `err` here
    // whenever this page is the one open to show it, then consumed so it does
    // not re-fire on the next unrelated broadcast.
    const [carryoverNotice, setCarryoverNotice] = useSharedState<string>("carryoverNotice", "");
    useEffect(() => {
        if (!carryoverNotice) return;
        setErr(carryoverNotice);
        setCarryoverNotice("");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [carryoverNotice]);

    // Register this page's End/Submit into the carryover-lock bridge so the
    // lock dialog (mounted separately in TimerLayout, reachable from any
    // page) can drive a REAL submit rather than reimplementing one. The
    // registered functions are stable (registered once) and always call
    // through refs to the LATEST resetTimer/submitTime closures, because the
    // bridge can be invoked renders after it was registered and a stale
    // closure here would submit against yesterday's isRunning/currentBuildId.
    const resetTimerRef = useRef<() => void>(() => {});
    const submitTimeRef = useRef<() => Promise<void>>(async () => {});
    // Function DECLARATIONS (resetTimer, submitTime below) are hoisted within
    // this component call, so assigning them here - before their textual
    // definition further down - still captures THIS render's closure.
    resetTimerRef.current = resetTimer;
    submitTimeRef.current = submitTime;
    useEffect(() => {
        carryoverBridge.end = () => resetTimerRef.current();
        carryoverBridge.submit = () => submitTimeRef.current();
        return () => {
            carryoverBridge.end = null;
            carryoverBridge.submit = null;
        };
    }, []);

    // Default the batch unit count to the PN's qty-to-build - once per harness
    // (and kit), not on every render that happens to see the kit.
    //
    // Keyed on plain values, never on `buildKit` itself: every broadcast from
    // main (each 1 s tick, and 100 ms after ANY updateSharedData) hands back a
    // fresh copy of the kit, so the old [selectedHarn, buildKit] effect re-ran
    // on every one - and its setBatchUnits is an updateSharedData, which
    // provoked the next broadcast. With a kit loaded that was a self-sustaining
    // 7-10 broadcasts a second, idle or not (2026-10-06, through the real
    // Choose Kit flow). It snapped a typed Units count back to the kit
    // quantity, and it re-armed the crew-change settle window above faster
    // than that window could expire, so a second operator added mid-build
    // never rolled the segment and was recorded nowhere.
    //
    // Only while idle: this page remounts on every pause-reason detour, which
    // resets the ref, and a batch already running keeps the count it started
    // with. Not before the real timerDone and harness have arrived either -
    // their placeholders (true, "") would read as an idle page whose harness
    // just changed.
    const batchUnitsDefaultedFor = useRef<string | null>(null);
    useEffect(() => {
        if (!timerDoneLoaded || !selectedHarnLoaded || kitRev == null || unitsTotal <= 0) return;
        const key = `${kitRev}|${selectedHarn}|${unitsTotal}`;
        if (batchUnitsDefaultedFor.current === key) return;
        batchUnitsDefaultedFor.current = key;
        if (timerDone) setBatchUnits(unitsTotal);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [timerDoneLoaded, selectedHarnLoaded, kitRev, selectedHarn, unitsTotal, timerDone]);

    useEffect(() => {
        if (selectedHarn !== lastSelectedHarn.current) {
            timesFetched.current = false;
            lastSelectedHarn.current = selectedHarn;
        }
    }, [selectedHarn]);

    useEffect(() => {
        if (!selectedHarn || timesFetched.current) return;
        timesFetched.current = true;
        async function loadBuiltCount() {
            // fetchTimes still loads the chart's history; the built COUNT is this
            // job's run only (countOnRev - HYSC-10004, 2026-10-07).
            await fetchTimes(selectedHarn, timerMode.id);
            if (buildKit) {
                const harness = buildKit.harnesses.find((h) => h.partNum === selectedHarn);
                if (harness) setHarnTotal(harness.buildNumber);
                const n = await countOnRev(selectedHarn, timerMode.id, buildKit.REV);
                if (n != null) setHarnBuilt(n);
            }
        }
        loadBuiltCount();
    }, [selectedHarn, buildKit]);

    // Refresh counts when a time is submitted
    useEffect(() => {
        timesFetched.current = false;
    }, [refreshTrigger]);

    const execQuery = async (requestedQuery: string, params: unknown[] = []): Promise<any> => {
        try {
            const response = await fetch("http://localhost:5000/api/query", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ query: requestedQuery, params }),
            });
            const data = await response.json();

            if (data.success === false) return false;
            return data;
        } catch (err: any) {
            console.log(err);
            return false;
        }
    };

    /** Transactional endpoints (build start / segment roll). Throws on failure
     *  so a half-written build can never be mistaken for a started one. */
    const postApi = async (route: string, body: unknown): Promise<any> => {
        const response = await fetch(`http://localhost:5000${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const data = await response.json();
        if (!data?.success) throw new Error(data?.error || `${route} failed`);
        return data.result;
    };

    /** Whether HARNBUILDSEGCREW exists yet (RT-MCS 1.0.32 creates it) - the
     *  batch writes its crew rows only then. No answer counts as "not yet". */
    const crewTablePresent = async (): Promise<boolean> => {
        try {
            const response = await fetch("http://localhost:5000/api/build/crew-table");
            const data = await response.json();
            return data?.success === true && data?.result?.present === true;
        } catch {
            return false;
        }
    };

    /** Writes that must not fail quietly.
     *
     *  execQuery above returns `false` for every failure and throws nothing, so
     *  an INSERT that never happened is indistinguishable from one that did.
     *  That is fine for the reads it is used for and wrong for anything that
     *  records time - use this instead, and let the caller decide what to tell
     *  the operator. The server's own message is preserved: "attempt to write a
     *  readonly database" is the sentence that explains the whole problem. */
    const execWrite = async (
        query: string,
        params: unknown[] = [],
        // Randy, 2026-09-12: a write that only needs to LAND, not to hand
        // anything back, must survive the database being out of reach - it is
        // kept on the panel and uploaded when contact returns. Pass the kind so
        // the queue can say what is waiting. Writes whose result the page uses
        // next (a new build id) must NOT be queueable: the page cannot write
        // against an id that does not exist yet.
        queueable?: { kind: string }
    ): Promise<any> => {
        const response = await fetch("http://localhost:5000/api/query", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
                queueable ? { query, params, queueable: true, kind: queueable.kind } : { query, params }
            ),
        });
        const data = await response.json();
        if (!data?.success) throw new Error(data?.error || "the database rejected the write");
        return data.result;
    };

    // --- Bobbin change: timed apart from the braid -----------------------
    // Randy, 2026-09-14: bobbin changes are timed on the side of a Braid run.
    // Randy, 2026-10-05: they are costed apart (allocated by yarn used), so the
    // braid clock HOLDS while a change is open - the build stays running, it
    // just earns nothing until the change is closed (main.js timer-hold). Same
    // rule as the RT-MCS phone timer, which writes the same MSTIMERBOBBIN rows
    // (one per change; RT-MCS creates the table). Pause, End, Submit and a
    // QuickBooks clock-out all close an open change first. A batch Submit moves
    // the build's rows onto the first of its new builds (submitBatch).
    const BRAID_MODE = 8;
    const [bobbinStart, setBobbinStart] = useSharedState<string | null>("bobbinStart", null);

    async function startBobbin() {
        if (bobbinStart || !isRunning || timerMode.id !== BRAID_MODE || !currentSegmentId) return;
        const at = formatTimestamp(new Date().toISOString());
        // Hold from the tap, so the braid loses exactly the change's own time.
        window.electron.timerHold({ held: true });
        try {
            // Not queueable: the change is only real if it is on record while
            // the operator is still standing at the machine.
            await execWrite(
                `INSERT INTO MSTIMERBOBBIN (HARN, REV, BUILDID, BUILDERID, STATION, STARTTIME, ENDTIME)
                 SELECT ${sqlFor("?, ?, ?, ?", "?::text, ?::integer, ?::integer, ?::integer")}, stationId, ${sqlFor("?", "?::text")}, '' FROM HARNBUILDSEGMENTS WHERE segmentId = ?`,
                [selectedHarn, buildKit?.REV ?? null, currentBuildId || null, selectedUser?.Id, at, currentSegmentId]
            );
            setBobbinStart(at);
            setErr("");
        } catch (e: any) {
            // No change on record, so none happened: give the braid its time back.
            window.electron.timerHold({ held: false, undo: true });
            setErr(`Could not start the bobbin change: ${e?.message ?? e}`);
        }
    }

    /** Close whatever change this builder has open. Safe to call when none is.
     *  `force` writes even when this panel has no change on screen - Submit
     *  uses it so a change orphaned by a crash cannot stay open for good. */
    async function closeBobbin(force = false, stamp?: string) {
        if (!bobbinStart && !force) return;
        // `stamp` is the pause moment when a pause closes the change: the pause
        // row opens with the very same text, which is how Resume recognises
        // the pause that interrupted a change (reopenBobbinAfterPause).
        const at = stamp ?? formatTimestamp(new Date().toISOString());
        // Restart the braid clock from the frozen value (a no-op when nothing is
        // held). Pause/End/clock-out stop it again straight after.
        window.electron.timerHold({ held: false });
        setBobbinStart(null);
        try {
            await execWrite(
                `UPDATE MSTIMERBOBBIN
                    SET ENDTIME = ?, SECONDS = ${sqlFor(
                        "MAX(0, CAST(strftime('%s', ?) AS INTEGER) - CAST(strftime('%s', STARTTIME) AS INTEGER))",
                        // RT-MCS FloorTimer CloseBobbin's PostgreSQL twin.
                        "GREATEST(0, CAST(EXTRACT(EPOCH FROM CAST(? AS timestamp) - CAST(STARTTIME AS timestamp)) AS integer))"
                    )}
                  WHERE BUILDERID = ? AND ENDTIME = ''`,
                [at, at, selectedUser?.Id],
                // The row already exists, so ending it late is still correct.
                { kind: "ending a bobbin change" }
            );
        } catch (e: any) {
            setErr(`Could not end the bobbin change: ${e?.message ?? e}`);
        }
    }

    /** Randy, 2026-10-20: "Pausing a timer in a change bobbin task and resuming
     *  starts the braiding timer again, not the bobbin change task." Pause closes
     *  the open change at the pause moment, so the paused time is never bobbin
     *  time. Resume gives the change back when that is what the pause
     *  interrupted: a Braid run, and a change of this build and builder closed at
     *  exactly the stamp the pause opened with. A plain pause, or an End, finds no
     *  such row and reopens nothing. Same rule as RT-MCS FloorResume (d990499);
     *  both write the same MSTIMERBOBBIN rows. */
    async function reopenBobbinAfterPause(pausedAt: string) {
        if (timerMode.id !== BRAID_MODE || bobbinStart || !currentBuildId || !currentSegmentId) return;
        try {
            const hit = await execWrite(
                "SELECT 1 AS hit FROM MSTIMERBOBBIN WHERE BUILDID = ? AND BUILDERID = ? AND ENDTIME = ?",
                [currentBuildId, selectedUser?.Id, pausedAt]
            );
            if (!Array.isArray(hit) || hit.length === 0) return;
            const at = formatTimestamp(new Date().toISOString());
            // Hold from the resume tap so the braid earns nothing while the change runs.
            window.electron.timerHold({ held: true });
            try {
                await execWrite(
                    `INSERT INTO MSTIMERBOBBIN (HARN, REV, BUILDID, BUILDERID, STATION, STARTTIME, ENDTIME)
                     SELECT ${sqlFor("?, ?, ?, ?", "?::text, ?::integer, ?::integer, ?::integer")}, stationId, ${sqlFor("?", "?::text")}, '' FROM HARNBUILDSEGMENTS WHERE segmentId = ?`,
                    [selectedHarn, buildKit?.REV ?? null, currentBuildId, selectedUser?.Id, at, currentSegmentId]
                );
                setBobbinStart(at);
            } catch (e: any) {
                window.electron.timerHold({ held: false, undo: true });
                throw e;
            }
        } catch (e: any) {
            setErr(`Could not resume the bobbin change: ${e?.message ?? e}`);
        }
    }

    const bobbinSeconds = bobbinStart
        ? Math.max(0, Math.floor((Date.now() - (parseTimestamp(bobbinStart)?.getTime() ?? Date.now())) / 1000))
        : 0;
    const bobbinClock = `${String(Math.floor(bobbinSeconds / 60)).padStart(2, "0")}:${String(bobbinSeconds % 60).padStart(2, "0")}`;

    // A build restored after a crash arrives mid-flight: it is not "done", the
    // clock already shows earned time, and Submit must be available without
    // pressing End first.
    useEffect(() => {
        if (!timerDone && !isRunning && displayTimer !== "00:00:00") setDisableSubmit(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // The pause a restart came back with, when the recovery page never ran (the
    // boot scan could not see the build - a file server still waking up after a
    // power cut - and the restored session landed straight here). The recovery
    // page consumes main's restoredPause itself, so this only ever picks up what
    // it left: without it, Resume would write no pause row and the break would
    // simply vanish. Matched on the restored session's own ids, read in the same
    // call, never on this page's not-yet-loaded shared state.
    useEffect(() => {
        let cancelled = false;
        window.electron.getSharedData().then((shared: any) => {
            const kept = shared?.restoredPause;
            if (cancelled || !kept?.start || pauseStart || shared?.isRunning || shared?.timerDone) return;
            const sameBuild =
                (Number(kept.segmentId) > 0 && Number(kept.segmentId) === Number(shared?.currentSegmentId)) ||
                (Number(kept.buildId) > 0 && Number(kept.buildId) === Number(shared?.currentBuildId));
            if (!sameBuild) return;
            setPauseStart(kept.start);
            if (kept.reason?.Id) _setSharedPauseReason(kept.reason);
            setActiveButton("pause");
            window.electron.updateSharedData({ restoredPause: null });
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // --- QuickBooks Time clock link -------------------------------------
    // A builder who is opted in (HARNBUILDERS.qbAutoPause) cannot be timed
    // while clocked out: a running build pauses itself, and Start is blocked
    // until they clock back in. Clocking IN never auto-resumes - being back on
    // the clock does not mean they are back on this harness.
    const CLOCK_POLL_MS = 30_000;
    const CLOCK_STALE_MS = 3 * 60_000; // poller runs every 30s; 3 min = clearly dead
    const [clockBlocked, setClockBlocked] = useState(false);
    // Randy, 2026-11-16: the poller sat dead for 8 days (its token had
    // expired) and nobody knew - clocking out paused nothing. Stale still
    // never reads as clocked out, but an opted-in builder is now told that
    // the clock link is down, so they pause the timer themselves.
    const [clockStale, setClockStale] = useState(false);
    const autoPausedRef = useRef(false);

    useEffect(() => {
        if (!selectedUser?.Id) return;
        let cancelled = false;

        async function checkClock() {
            const data = await execQuery(
                `SELECT b.qbAutoPause, b.qbTimeUserId, s.onTheClock, p.lastPollAt,
                        (SELECT Id FROM HARNBUILDPAUSEREASONS WHERE reason_name = ? LIMIT 1) AS reasonId
                   FROM HARNBUILDERS b
              LEFT JOIN QBTIMESTATUS s ON ${sqlFor(
                  "s.qbTimeUserId = b.qbTimeUserId",
                  // integer against text on PostgreSQL (FloorTimer.cs FloorClockedOut)
                  "CAST(s.qbTimeUserId AS text) = CAST(b.qbTimeUserId AS text)"
              )}
              LEFT JOIN QBTIMEPOLL   p ON p.id = 1
                  WHERE b.Id = ?`,
                [CLOCKED_OUT_REASON, selectedUser!.Id]
            );
            if (cancelled) return;
            const row = data?.result?.[0];
            if (!row || Number(row.qbAutoPause) !== 1 || !row.qbTimeUserId) {
                setClockBlocked(false);
                setClockStale(false);
                return;
            }

            // If the poller has stopped, clock state is unknown. Unknown must
            // never read as "clocked out" - that would pause the whole floor
            // the moment the poller or the network hiccups.
            const polled = parseTimestamp(row.lastPollAt);
            if (!polled || Date.now() - polled.getTime() > CLOCK_STALE_MS) {
                setClockBlocked(false);
                setClockStale(true);
                return;
            }
            setClockStale(false);

            const offTheClock = Number(row.onTheClock) === 0;
            setClockBlocked(offTheClock);

            if (offTheClock && isRunning && !timerDone && !autoPausedRef.current) {
                autoPausedRef.current = true;
                const pausedAt = formatTimestamp(new Date().toISOString());
                closeBobbin(false, pausedAt);
                window.electron.timerPause();
                setIsRunning(false);
                // Move the lit indicator to Pause, which is where the timer now
                // is. Left on Start it stayed green through the whole break.
                setActiveButton("pause");
                setPauseStart(pausedAt);
                setEndTime(pausedAt);
                // Preset the reason so the existing resume path writes a proper
                // pause row without sending the operator to the reason screen.
                if (row.reasonId) {
                    window.electron.updateSharedData({
                        pauseReason: { Id: String(row.reasonId), name: CLOCKED_OUT_REASON },
                    });
                }
                setErr(`${selectedUser!.name} clocked out of QuickBooks - timer paused`);
            }
            if (!offTheClock) autoPausedRef.current = false;
        }

        checkClock();
        const id = window.setInterval(checkClock, CLOCK_POLL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(id);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedUser?.Id, isRunning, timerDone]);

    // --- Station commands: the glasses (or the phone) controlling this build ---
    // Randy, 2026-12-21: "Full control of Pi builds" from the AR glasses. RT-MCS
    // never touches this panel's segment; it queues a command (HPP schema 0057
    // mstimercmd, contract HPP docs/glasses/GLASSES-TIMER-CONTRACT.md section 7)
    // and this runner carries it out with the very code the buttons run, then
    // answers APPLIED or REFUSED with one line for the wearer. It never guesses:
    // a Submit that would ask a question the command did not answer is refused
    // with "Finish on the timer".
    //
    // Shared-state rule (see the second-operator effect): decide from refs after
    // a short settle, never from a value captured when the poll was scheduled.
    const stationCmdRunner = useRef<(cmd: StationCommand) => Promise<void>>(async () => {});
    /** Set only while a remote Submit runs: the answers the questions take
     *  instead of opening their dialogs, and what was missing. */
    const remoteAnswerRef = useRef<{
        decision: "EXTRA" | "SPREAD" | null;
        stepDone: Record<string, number> | null;
        needs: string | null;
    } | null>(null);
    const errRef = useRef<unknown>(err);
    errRef.current = err;

    useEffect(() => {
        if (!selectedUserLoaded || !timerDoneLoaded) return;
        let cancelled = false;
        let busy = false;
        let nextAt = 0;
        const tick = async () => {
            if (cancelled || busy || Date.now() < nextAt) return;
            const L = latest.current;
            // Only a build open on this panel can be commanded; nothing to ask otherwise.
            if (L.timerDone || !(Number(L.currentBuildId) > 0) || !L.selectedUser?.Id) return;
            busy = true;
            try {
                const r = await fetch("http://localhost:5000/api/remote/pending")
                    .then((x) => x.json())
                    .catch(() => null);
                if (!r?.success) return;
                if (r.unavailable) {
                    nextAt = Date.now() + STATION_CMD_IDLE_MS;
                    return;
                }
                const cmd = r.result as StationCommand | null;
                if (!cmd) return;
                await new Promise((res) => setTimeout(res, 400));
                if (cancelled) return;
                const claim = await postApi("/api/remote/claim", { id: cmd.cmdId }).catch(() => null);
                if (!claim?.claimed) return;
                await stationCmdRunner.current(cmd);
            } catch (e) {
                console.warn("station command failed:", e);
            } finally {
                busy = false;
            }
        };
        const id = window.setInterval(tick, STATION_CMD_POLL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(id);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedUserLoaded, timerDoneLoaded]);

    // --- Second operator: back to one crew member, on its own ------------
    // Two people on one harness record double time, and the expensive failure
    // is forgetting to drop the pairing: every later harness then bills twice
    // the labour, silently, until someone questions the numbers. So the pairing
    // is released whenever the operation that justified it is over - a
    // submitted time, a different harness, or the shift ending - and NEVER
    // mid-run, which would under-record work two people are actually doing.
    const releaseSecondOperator = useCallback(
        (why: string) => {
            setSecondaryBuilders((prev) => {
                if (prev.length === 0) return prev;
                console.log(`Second operator released: ${why}`);
                return [];
            });
        },
        [setSecondaryBuilders]
    );

    // Shift end. The same clock-out that pauses the timer ends the pairing:
    // whoever was helping is not on the clock either.
    useEffect(() => {
        if (clockBlocked) releaseSecondOperator("clocked out of QuickBooks");
    }, [clockBlocked, releaseSecondOperator]);

    // A different harness PN is a different operation. Only while idle - a
    // harness cannot change mid-run, and rolling a segment here would be wrong.
    //
    // Not before the shared values have arrived: this page remounts on every
    // trip to the pause-reason screen, and the placeholder timerDone (true)
    // seen on that first render released the second operator mid-build, every
    // time, with the segment still recorded as two people (2026-09-09).
    useEffect(() => {
        if (!timerDoneLoaded || !selectedHarnLoaded) return;
        if (timerDone) releaseSecondOperator("harness changed");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedHarn, timerDoneLoaded, selectedHarnLoaded]);

    // --- Database writability -------------------------------------------
    // A read-only share is invisible until something tries to write: the app
    // starts, the builder list loads, the clock counts up, and every INSERT
    // fails. After a power cut the Pi is routinely up before the file server,
    // which is how a build came to be started against a read-only database on
    // 2026-08-31. Start is blocked until the database can actually take a write
    // - but only on a definite "no". An unreachable status endpoint is unknown,
    // not bad, and unknown must never stop the floor from working.
    const DB_POLL_MS = 30_000;
    const [dbBlocked, setDbBlocked] = useState(false);
    // Writes being held on this panel because the database is out of reach.
    // Randy, 2026-09-12: say so while it is happening, and stop saying it the
    // moment the database has CONFIRMED them - the count comes back from the
    // backend and only reaches zero once every one has been accepted, so the
    // warning clears itself on the truth rather than on a timer.
    const [pendingWrites, setPendingWrites] = useState(0);
    const [rejectedWrites, setRejectedWrites] = useState(0);

    /** null when the database is writable (or unknown); otherwise the reason. */
    const checkDbWritable = async (): Promise<string | null> => {
        try {
            const response = await fetch("http://localhost:5000/api/db-status");
            const data = await response.json();
            setPendingWrites(Number(data?.pendingWrites ?? 0));
            setRejectedWrites(Number(data?.rejectedWrites ?? 0));
            if (data?.writable === false) {
                const why = String(data?.writeError || data?.error || "the share is read-only");
                setDbBlocked(true);
                return why;
            }
            setDbBlocked(false);
            return null;
        } catch {
            setDbBlocked(false);
            return null;
        }
    };

    useEffect(() => {
        checkDbWritable();
        const id = window.setInterval(checkDbWritable, DB_POLL_MS);
        return () => window.clearInterval(id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** The pause row is what keeps the paused window OUT of this build's time.
     *  If it is not written, that window is silently charged to the build - so
     *  this throws with the real reason and the caller refuses to resume. */
    async function insertPause() {
        const pauseEnd = formatTimestamp(new Date().toISOString());
        if (!sharedPauseReason) return;
        await execWrite(
            "INSERT INTO HARNBUILDTIMES (buildId, startTime, endTime, harnNumber, REV, builderId, timeTypeId, pauseReasonId) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
            [currentBuildId, pauseStart, pauseEnd, liveHarn, buildKit?.REV, selectedUser?.Id, 4, sharedPauseReason.Id],
            // Held on the panel if the database is out of reach. Without this a
            // break taken during an outage is charged to the build as worked
            // time, which is the expensive direction to be wrong in.
            { kind: "pause row" }
        );
    }

    // Local time in "YYYY-MM-DD HH:mm:ss": sorts correctly as text (ORDER BY
    // startTime) and parses with new Date() (the old dd/mm/yyyy-HH:mm:ss did
    // neither - analytics durations came back NaN).
    function formatTimestamp(iso: string): string {
    const d = new Date(iso);
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    const HH = String(d.getHours()).padStart(2, '0');
    const MM = String(d.getMinutes()).padStart(2, '0');
    const SS = String(d.getSeconds()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd} ${HH}:${MM}:${SS}`;
    }

    async function startTimer() {
        if (isRunning) return;
        if (clockBlocked) {
            setErr(`${selectedUser?.name ?? "This builder"} is clocked out of QuickBooks - clock in to start timing`);
            return;
        }
        // item 1(c): this is the Resume path (a paused build with a segment on
        // record) - never resume one the database already closed. Checked
        // BEFORE window.electron.timerStart() below: once that fires the clock
        // is running again, and there would be nothing left to undo cleanly.
        if (!timerDone && currentSegmentId > 0) {
            const checkedSegmentId = currentSegmentId;
            const result = await checkSegmentStatus(checkedSegmentId, displayTimer, timerMode.id);
            if (isSegmentStale(result.status)) {
                // finding [2] (roll race): re-read the freshest id before
                // clearing - a crew-change roll could have closed
                // checkedSegmentId and opened a new one while this query was
                // in flight, in which case the new segment is still
                // legitimately open and must not be wiped.
                const fresh = await window.electron.getSharedData();
                if (Number(fresh?.currentSegmentId ?? 0) === checkedSegmentId) {
                    // Closed from elsewhere (an RT-MCS release) is not the same
                    // as submitted: the build may go on in a newer segment, or
                    // have been ended by someone else - say so either way. A
                    // build picked up in a newer segment is NOT resumed by
                    // this same press: the operator sees who changed the crew
                    // first, then presses Resume again.
                    if (result.status !== "closed") {
                        clearCarryoverClock(result.message);
                        setPauseStart(null);
                        setActiveButton(null);
                        return;
                    }
                    const state = await settleClosedSegment(result.message ?? "");
                    if (state !== "open") {
                        if (state === "adopted" || state === "unknown") setActiveButton(pauseStart ? "pause" : null);
                        return;
                    }
                }
            }
        }
        // Checked at the moment of the press, not just on the 30s poll: the
        // window this exists for is the few minutes after a power cut, when it
        // flips from read-only to writable.
        const notWritable = await checkDbWritable();
        if (notWritable) {
            // handleButtonClick has already lit Start green. Put the indicator
            // back where the timer actually is.
            setActiveButton(pauseStart ? "pause" : null);
            setErr(`Database is not writable - nothing would be recorded (${notWritable})`);
            return;
        }
        // 2026-10-19: a new build needs its job's REV (reloaded from the job if the kit is missing).
        const startRev = timerDone ? await kitRevNow() : Number(buildKit?.REV) || null;
        if (timerDone && startRev == null && !(packDraft?.rev)) {
            setActiveButton(pauseStart ? "pause" : null);
            setErr("No job (REV) for this build - the timer has lost which job it is on (it restarted?). Go back to Jobs, pick the job again, then Start.");
            return;
        }
        // Randy 2026-10-16 - both switched off by default, and then nothing
        // here runs. Asked BEFORE the clock starts: a Cancel, or a Resume
        // refused, leaves everything exactly where it was.
        const f = await timerFeatures();
        // A packaging session needs its harnesses before it can start.
        const packStart =
            timerDone && f.sharedSessions && timerMode.id === PACKAGING_MODE
                ? (packDraft?.rows ?? []).filter((r) => r.on && r.qty > 0)
                : null;
        if (packStart && !packStart.length) {
            setActiveButton(null);
            setErr("Pick the harnesses you are packaging, and how many, then press Start.");
            setPackPickerOpen(true);
            return;
        }
        let resumeNote = "";
        if (f.pausedFree) {
            if (timerDone) {
                if (!(await warnHeldBuilds())) {
                    setActiveButton(null);
                    return;
                }
            } else {
                const r = await checkResumePeople();
                if (!r.go) {
                    setActiveButton(pauseStart ? "pause" : null);
                    return;
                }
                resumeNote = r.note;
            }
        }
        window.electron.timerStart();
        if (pauseStart) {
            // Decided by whether rows exist, not by the Batch box: the box can be
            // ticked or cleared mid-run now, so a build that started as a single
            // keeps writing its pause rows, and a batch that turns single keeps
            // queueing until Submit creates its build.
            if (!currentBuildId && !timerDone) {
                // No build row exists yet - queue the pause; submit attaches it
                // to the build row(s) it creates.
                const queued = {
                    start: pauseStart,
                    end: formatTimestamp(new Date().toISOString()),
                    reasonId: sharedPauseReason?.Id,
                };
                setBatchPauses((prev) => [...prev, queued]);
                setPauseStart(null);
            } else {
                try {
                    await insertPause();
                    // Consumed: it is on record now. Left set, a later batch
                    // Submit counted it a second time as "never resumed".
                    const pausedAt = pauseStart;
                    setPauseStart(null);
                    // A pause that interrupted a bobbin change resumes the change.
                    if (!timerDone) await reopenBobbinAfterPause(pausedAt);
                } catch (e: any) {
                    // Without this row the paused window is charged to the build
                    // as worked time. Refuse the resume rather than quietly
                    // inflating someone's build: undo the clock we just started
                    // and leave the operator paused, exactly where they were.
                    window.electron.timerPause();
                    setIsRunning(false);
                    setActiveButton("pause");
                    setErr(`Could not record the pause: ${e?.message ?? e}`);
                    return;
                }
            }
        }

        if (timerDone) {
            const startTime = formatTimestamp(new Date().toISOString());
            setStartTime(startTime);
            setCurrentSegmentStart(startTime);
            setTimerDone(false);
            setIsRunning(true);
            setErr("");
            setDbSuccess("Submit");

            // The pause queue is emptied at EVERY start rather than only on a
            // successful submit: a run that was abandoned, or whose submit
            // failed, would otherwise hand its pauses to whatever ran next.
            setBatchPauses([]);
            // Same rule for a failed batch's carried crew.
            setBatchCrew([]);
            // Batch runs open a live build too (2026-09-13). They used to write
            // nothing until Submit, which left a batch in progress invisible to
            // crash recovery and to the database's one-place-at-a-time rule, so
            // the RT-MCS phone timer could start the same builder on a second
            // build. Submit still drops this build and slices the window across
            // the units - submitBatch's discard path, which carries its pauses.

            // Nobody is the builder AND the second operator (2026-09-25) -
            // secondOperator.tsx's candidate list already excludes the
            // primary, but this writes straight from shared state, so it
            // gets the same defensive filter as segment-roll.
            const startSecondaryIds = secondaryBuilders
                .map((b) => Number(b.Id))
                .filter((id) => id !== Number(selectedUser?.Id ?? -1));
            // One transaction: a crash between these inserts used to leave a
            // build row with no segment, which carries no time and is invisible
            // to the recovery scan.
            inFlight.start = true;
            // A packaging session is a batch of one unit per checked quantity,
            // each on its own harness (Submit splits it - submitBatch).
            const packPns = packStart ? packStart.map((r) => ({ pn: r.pn, qty: Math.floor(r.qty) })) : null;
            if (packPns) {
                setBatchMode(true);
                setBatchUnits(packPns.reduce((t, p) => t + p.qty, 0));
            }
            try {
                const created = await postApi("/api/build/start", {
                    harnNumber: packPns ? packPns[0].pn : selectedHarn,
                    rev: packPns ? packDraft?.rev ?? startRev : startRev,
                    builderId: selectedUser?.Id,
                    timeTypeId: timerMode.id,
                    numberOfBuilders: startSecondaryIds.length + 1,
                    secondaryBuilderIds: startSecondaryIds,
                    startTime,
                    ...(packPns ? { pack: { msid: packDraft?.msid, pns: packPns } } : {}),
                });
                if (packPns) {
                    const session: PackSession = {
                        buildId: Number(created.buildId) || 0,
                        packId: Number(created.packId) || 0,
                        msid: Number(packDraft?.msid) || 0,
                        rev: Number(packDraft?.rev ?? startRev) || 0,
                        job: packDraft?.job ?? "",
                        pns: packPns,
                    };
                    window.electron.updateSharedData({ packSession: session, packDraft: null });
                    setPackSession(session);
                    setPackDraft(null);
                }
                // Main first, directly, as after a roll: the page may have
                // left (the pause detour) while this write was out.
                window.electron.updateSharedData({ currentBuildId: created.buildId, currentSegmentId: created.segmentId });
                setCurrentBuildId(created.buildId);
                setCurrentSegmentId(created.segmentId);
                // Point the heartbeat at the new segment - and give it every
                // second already on the clock. The clock started BEFORE the
                // write above (Start must not wait on the database), so a slow
                // RtMcs - a 15 s lock wait plus a retry - left those seconds on
                // screen but in no segment, and a Submit recorded less than
                // the clock showed (Randy, 2026-10-07: "fix the time
                // discrepancy"). After timer-reset the segment base is 0, so
                // this is everything since Start.
                window.electron.timerSegment({
                    segmentId: created.segmentId,
                    segmentAccumSeconds: Number(await window.electron.getSegmentSeconds()) || 0,
                });
            } catch (e: any) {
                // Fail loudly: previously every write error here was swallowed
                // and the operator timed a build that was never recorded.
                // Reset, not just pause: the seconds of a Start that recorded
                // nothing must not ride onto the next Start's first segment
                // (which now takes every second on the clock).
                window.electron.timerReset();
                setIsRunning(false);
                setTimerDone(true);
                setActiveButton(null);
                // RT-MCS's one-place refusal names nobody - say who, and where.
                const open = isOnePlaceRefusal(e)
                    ? await findOpenElsewhere([Number(selectedUser?.Id ?? 0), ...startSecondaryIds], 0).catch(() => [])
                    : [];
                setErr(
                    open.length
                        ? `Could not start the build - ${open.map(describeOpenElsewhere).join("; ")}. ` +
                              "One place at a time: finish it there first."
                        : `Could not start the build: ${e?.message ?? e}`
                );
                if (open.length) offerRelease(open[0], "Press Start again.");
            } finally {
                inFlight.start = false;
            }
            return;
        }
        setIsRunning(true);
        setErr(resumeNote);
        setDbSuccess("Submit");
    }

    function pauseTimer() {
        // A crew-change roll that is out will want to restart the clock it
        // paused - the operator has stopped it on purpose (see handleBuilderChange).
        if (inFlight.roll) inFlight.stoppedDuringRoll = true;
        // One stamp for the bobbin close and the pause row's start, so Resume can match them.
        const pauseStartTime = formatTimestamp(new Date().toISOString());
        closeBobbin(false, pauseStartTime);
        // A new pause starts with no reason: the reason page sets it. Left over
        // from the last pause, it labelled this one if the operator walked away
        // from the reason page (and survived an update restart that way too).
        _setSharedPauseReason(undefined);
        window.electron.timerPause();
        setPauseStart(pauseStartTime);
        // Local "YYYY-MM-DD HH:mm:ss" like every other timestamp. This was the
        // one writer still emitting an ISO/UTC string, and a Submit straight
        // from a pause (Submit is enabled again when the pause-reason page
        // returns here) wrote that UTC instant into HARNBUILDSEGMENTS.endTime -
        // hours off the local stamps around it, and unparseable to the server's
        // parseLocalStamp.
        setEndTime(formatTimestamp(new Date().toISOString()));
        setIsRunning(false);
        setTimeout(() => {
            nav("/pause-reason-page");
        }, 50);
    }

    function resetTimer() {
        if (displayTimer === "00:00:00") return;
        if (inFlight.roll) inFlight.stoppedDuringRoll = true;
        closeBobbin();
        window.electron.timerPause();
        if (!timerDone) {
            const localEndTime = formatTimestamp(new Date().toISOString())
            setEndTime(localEndTime);
        }
        setIsRunning(false);
        setDisableSubmit(false);
    }

    // --- Extra-units question (Build mode only) ---------------------------
    // Randy, 2026-09-25: qty and built here are the exact numbers "Harness x
    // of y" (unitsLabel above) is built from - asking from any other source
    // would let this question and that label disagree about the same
    // harness. HARNBUILDTIMES.unitDecision is added by this app's own migrate
    // (server.ts) AND, separately, by an RT-MCS agent doing the same thing -
    // the Pi may get this release before RT-MCS is republished, so every read
    // and write of the column checks for it first and skips the whole feature
    // (question, flag, exclusion) when it is missing rather than throwing a
    // "no such column" error into a submit.
    const unitDecisionColumnRef = useRef<boolean | null>(null);
    async function columnSupportsUnitDecision(): Promise<boolean> {
        if (unitDecisionColumnRef.current !== null) return unitDecisionColumnRef.current;
        try {
            const data = await execQuery(
                sqlFor(
                    `SELECT COUNT(*) AS n FROM pragma_table_info('HARNBUILDTIMES') WHERE name = 'unitDecision'`,
                    `SELECT COUNT(*) AS n FROM information_schema.columns
                      WHERE table_schema = current_schema() AND table_name = 'harnbuildtimes' AND column_name = 'unitdecision'`
                )
            );
            const present = !!data?.result && Number(data.result[0]?.n ?? 0) > 0;
            unitDecisionColumnRef.current = present;
            if (!present) console.warn("HARNBUILDTIMES.unitDecision not present yet - skipping the extra-units question");
            return present;
        } catch {
            unitDecisionColumnRef.current = false;
            return false;
        }
    }

    type UnitDecision = "EXTRA" | "SPREAD";
    type ExtraUnitsArgs = {
        qty: number;
        remaining: number;
        units: number;
        harn: string;
        /** Overmold / Prebuild / Strip & Crimp: the step's name and the units it
         *  already has on the run. Absent for Build. */
        step?: { name: string; done: number };
    };
    const [extraUnitsPrompt, setExtraUnitsPrompt] = useState<
        (ExtraUnitsArgs & { resolve: (choice: UnitDecision | "CANCEL") => void }) | null
    >(null);

    /** Resolves once the operator picks a button on the extra-units dialog. */
    function askExtraUnitsQuestion(args: ExtraUnitsArgs): Promise<UnitDecision | "CANCEL"> {
        // A station command's Submit (runStationCommand): its answer, or refuse - never guess.
        const remote = remoteAnswerRef.current;
        if (remote) {
            if (remote.decision) return Promise.resolve(remote.decision);
            remote.needs = "it asks whether these are extra harnesses or the same time spread across the order.";
            return Promise.resolve("CANCEL");
        }
        return new Promise((resolve) => setExtraUnitsPrompt({ ...args, resolve }));
    }

    function answerExtraUnits(choice: UnitDecision | "CANCEL") {
        extraUnitsPrompt?.resolve(choice);
        setExtraUnitsPrompt(null);
    }

    /** The units this step already has on the run, for the extra-units question.
     *  Build: the "Harness x of y" count. Overmold / Prebuild / Strip & Crimp
     *  (Randy 2026-11-16): finished rows of THAT step on this harness and REV,
     *  SPREAD rows left out - countOnRev, the same count as RT-MCS's
     *  FloorUnitsOn(..., mode). `fresh` re-reads Build's count too (the dialog
     *  can stay open while someone else finishes units). Null = unknown. */
    async function unitsDoneOnStep(fresh: boolean): Promise<number | null> {
        if (timerMode.id === 1) {
            if (!fresh || kitRev == null) return unitsBuilt;
            try {
                const progress = await fetchHarnProgress(kitRev, jobKitId);
                return progress.get(selectedHarn)?.built ?? unitsBuilt;
            } catch {
                return unitsBuilt;
            }
        }
        const rev = await kitRevNow();
        if (rev == null) return null;
        return countOnRev(selectedHarn, timerMode.id, rev).catch(() => null);
    }

    /** Ask, if this submit (`units` of them, on Build or one of its counted
     *  sub-steps) would run past what the order has left for that step.
     *  `severalHarns`: a shared prebuild or packaging session - its units land
     *  on several harnesses, so there is no one harness to be over and the
     *  question is never asked (RT-MCS SubmitCore: `unitHarns == null`).
     *  Returns null when the question does not apply (wrong mode, no schedule
     *  data yet, column missing, or units fit) - the caller writes no flag at
     *  all in that case, same as before this feature existed. */
    async function maybeAskExtraUnits(units: number, severalHarns = false): Promise<UnitDecision | null | "CANCEL"> {
        if (!COUNTED_STEP_MODES.includes(timerMode.id) || severalHarns || unitsTotal <= 0) return null;
        const done = await unitsDoneOnStep(false);
        if (done === null) return null;
        const remaining = unitsTotal - done;
        if (unitsPastOrder(units, unitsTotal, done) === 0) return null;
        if (!(await columnSupportsUnitDecision())) return null;
        return askExtraUnitsQuestion({
            qty: unitsTotal,
            remaining,
            units,
            harn: selectedHarn,
            step: timerMode.id === 1 ? undefined : { name: modeName(timerMode.id), done },
        });
    }

    // --- "Finished this step for these units?" (Harness Steps) -----------
    // Randy, 2026-10-20 (HPP docs/HARNESS-STEPS-DESIGN.md section 5, answer D):
    // a Prebuild or Strip & Crimp session can cover part of a step, so Submit
    // asks, one tick per harness, ticked by default. HARNBUILDTIMES.stepdone
    // = 1 finished, 0 part only; every other step leaves it NULL. The column
    // comes with 0026-harnsteps.sql, so with no column there is no question
    // and nothing is written - same rule as unitDecision above.
    const stepDoneColumnRef = useRef<boolean | null>(null);
    async function columnSupportsStepDone(): Promise<boolean> {
        if (stepDoneColumnRef.current !== null) return stepDoneColumnRef.current;
        try {
            const data = await execQuery(
                sqlFor(
                    `SELECT COUNT(*) AS n FROM pragma_table_info('HARNBUILDTIMES') WHERE name = 'stepdone'`,
                    `SELECT COUNT(*) AS n FROM information_schema.columns
                      WHERE table_schema = current_schema() AND table_name = 'harnbuildtimes' AND column_name = 'stepdone'`
                )
            );
            // A failed read is not cached: the next Submit asks again.
            if (!data?.result) return false;
            const present = Number(data.result[0]?.n ?? 0) > 0;
            stepDoneColumnRef.current = present;
            if (!present) console.warn("HARNBUILDTIMES.stepdone not present yet - skipping the step-finished question");
            return present;
        } catch {
            return false;
        }
    }

    const [stepDonePrompt, setStepDonePrompt] = useState<{
        step: string;
        rows: { pn: string; units: number; done: boolean }[];
        resolve: (answer: Record<string, 0 | 1> | "CANCEL") => void;
    } | null>(null);

    /** Ask, on a Prebuild or Strip & Crimp submit, whether the step is finished
     *  for each harness's units. Null when the question does not apply - the
     *  rows then carry no stepdone. `unitHarns` is one entry per unit. */
    async function maybeAskStepDone(unitHarns: string[]): Promise<Record<string, 0 | 1> | null | "CANCEL"> {
        if (!STEP_DONE_MODES.includes(timerMode.id)) return null;
        if (!(await columnSupportsStepDone())) return null;
        const rows: { pn: string; units: number; done: boolean }[] = [];
        for (const pn of unitHarns) {
            const row = rows.find((r) => r.pn === pn);
            if (row) row.units++;
            else rows.push({ pn, units: 1, done: true });
        }
        // A station command's Submit: its ticks, and finished (ticked, the dialog's own default) where it gave none.
        const remote = remoteAnswerRef.current;
        if (remote) {
            const out: Record<string, 0 | 1> = {};
            for (const r of rows) out[r.pn] = remote.stepDone && Number(remote.stepDone[r.pn]) === 0 ? 0 : 1;
            return out;
        }
        return new Promise((resolve) => setStepDonePrompt({ step: modeName(timerMode.id), rows, resolve }));
    }

    function answerStepDone(ok: boolean) {
        if (!stepDonePrompt) return;
        const answer: Record<string, 0 | 1> = {};
        for (const r of stepDonePrompt.rows) answer[r.pn] = r.done ? 1 : 0;
        stepDonePrompt.resolve(ok ? answer : "CANCEL");
        setStepDonePrompt(null);
    }

    /** Batch submit: slice the timed window across the unit count. */
    async function submitBatch() {
        let units = Math.max(1, Math.floor(batchUnits));
        // Timer:SharedSessions packaging session: one unit per checked
        // quantity, each on its own harness - the time split by quantity, the
        // RT-MCS phone's SubmitCore exactly. The database's own rows are the
        // record (a session restored after a restart, or changed nowhere
        // else); the shared copy only covers a read that failed.
        let pack: PackSession | null = null;
        if ((await timerFeatures()).sharedSessions && Number(currentBuildId) > 0) {
            const read = await readPackOfBuild(Number(currentBuildId));
            pack = read !== undefined ? read : packSession?.buildId === Number(currentBuildId) ? packSession : null;
        }
        let unitHarns = pack ? expandPackUnits(pack.pns) : undefined;
        // A shared prebuild: the unit count is per harness - every harness in
        // the group gets that many units, and the time is split evenly across
        // all of them (design section 5).
        if (!pack && sharedPrebuild) {
            const perHarn = batchMode ? units : 1;
            if (perHarn * sharedPrebuild.members.length > 500) {
                setErr(`Not submitted - ${perHarn} units on each of ${sharedPrebuild.members.length} harnesses is more than 500.`);
                setDbSuccess("Submit");
                return;
            }
            unitHarns = sharedPrebuild.members.flatMap((pn) => Array<string>(perHarn).fill(pn));
        }
        if (unitHarns?.length) units = unitHarns.length;
        // 2026-10-19: reloaded from the job if the kit went missing (kitRevNow) - /api/build/batch refuses no REV.
        const packRev = pack?.rev || (await kitRevNow()) || undefined;

        // Extra-units question - BEFORE anything is written (setDbSuccess
        // below is just a label). A Cancel here must leave every row, the
        // clock and the live build exactly as they were.
        const decision = await maybeAskExtraUnits(units, !!unitHarns?.length);
        if (decision === "CANCEL") {
            setDbSuccess("Submit");
            return;
        }
        // Same rule: asked before anything is written, Cancel leaves it all.
        // Asked AFTER the extra-units question, like the RT-MCS phone.
        const stepDone = await maybeAskStepDone(unitHarns?.length ? unitHarns : Array<string>(units).fill(selectedHarn));
        if (stepDone === "CANCEL") {
            setDbSuccess("Submit");
            return;
        }

        setDbSuccess("Saving batch...");
        try {
            const startMs = new Date(startTime).getTime();
            const endMs = new Date(endTime).getTime();
            if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) {
                throw new Error("Bad time window - end the timer before submitting");
            }

            // A pause that was never resumed - pause, End, Submit - is still
            // open and was never queued, because queuing happens on Resume.
            // Without this the break sits inside the window with nothing to
            // show for it.
            const pauses = [...batchPauses];
            if (pauseStart) {
                pauses.push({
                    start: pauseStart,
                    end: endTime,
                    reasonId: sharedPauseReason?.Id,
                });
            }

            // The live build opened at Start - by the batch itself, or by a
            // single build switched to batch mid-run - already has rows (its
            // open segment, pause rows, crew segments). Take its pauses over,
            // drop it, and let the batch write its units fresh. The pauses go
            // into the shared queue BEFORE the drop, so a failed batch write
            // below still has them for the retry.
            const droppedBuildId = typeof currentBuildId == "number" ? currentBuildId : 0;
            // Randy, 2026-10-07: who was on each segment of the run. Every unit
            // gets an equal share of every segment, with that segment's people,
            // instead of the roster on screen now - see assets/crewSlices.ts.
            let crewStretches: CrewStretch[] = [];
            if (currentBuildId) {
                // Read before the drop: discarding resets the segment clock.
                const openSegmentSeconds = await window.electron.getSegmentSeconds();
                const liveSegmentId = Number((await window.electron.getSharedData())?.currentSegmentId ?? 0);
                let dropped: any;
                try {
                    dropped = await postApi("/api/build/discard", { buildId: currentBuildId });
                } catch (e) {
                    // Nothing open here to drop: RT-MCS may have ended this
                    // build, or rolled someone off it, from another timer.
                    const state = await reconcileLiveBuild();
                    if (state === "ended" || state === "idle") {
                        setDbSuccess("Submit");
                        return;
                    }
                    if (state === "adopted") {
                        throw new Error(
                            "Not submitted - the crew was changed from another timer a moment ago. Check the builders and Submit again."
                        );
                    }
                    throw e;
                }
                const carried = (dropped?.pauses ?? []).map((p: any) => ({
                    start: String(p.startTime ?? ""),
                    end: String(p.endTime ?? ""),
                    reasonId: p.pauseReasonId == null ? undefined : String(p.pauseReasonId),
                }));
                pauses.unshift(...carried);
                setBatchPauses((prev) => [...carried, ...prev]);
                crewStretches = resolveCrewStretches({
                    segments: Array.isArray(dropped?.segments) ? dropped.segments : [],
                    segCrew: Array.isArray(dropped?.segCrew) ? dropped.segCrew : null,
                    currentCrewIds: Array.isArray(dropped?.crewIds) ? dropped.crewIds : [],
                    openSegmentSeconds: Number(openSegmentSeconds) || 0,
                    liveSegmentId,
                });
                // Kept for a retry, like the pauses: once the build is dropped,
                // these are the only record of who was on it.
                setBatchCrew(crewStretches);
                setCurrentBuildId(0);
                setCurrentSegmentId(0);
                window.electron.timerSegment({ segmentId: null, segmentAccumSeconds: 0 });
            } else {
                // A retry after a write that failed past the drop above.
                const sharedNow = await window.electron.getSharedData();
                if (Array.isArray(sharedNow?.batchCrew)) crewStretches = sharedNow.batchCrew;
                // Time the clock kept counting after the failure (resumed to
                // carry on) belongs to the people on at the end.
                if (crewStretches.length) {
                    const onClock = Math.round(Number(sharedNow?.elapsedTime ?? 0) / 1000);
                    const carried = crewStretches.reduce((t, st) => t + Math.max(0, Number(st.seconds) || 0), 0);
                    if (onClock > carried) {
                        const lastAt = crewStretches.length - 1;
                        crewStretches = crewStretches.map((st, i) =>
                            i === lastAt ? { ...st, seconds: Number(st.seconds) + onClock - carried } : st
                        );
                    }
                }
            }

            // A batch's duration comes from the wall clock, so unlike a normal
            // build it is NOT pause-free - start-to-end covers every break in
            // between. The main-process timer IS pause-free (it freezes on
            // pause), so take the earned total from there. Otherwise a 30-minute
            // lunch is divided up and added to every unit in the batch, and the
            // total no longer matches the clock the operator was watching.
            const shared = await window.electron.getSharedData();
            const elapsedMs = Number(shared?.elapsedTime ?? 0);
            const windowMs = endMs - startMs;
            const workedMs = elapsedMs > 0 ? Math.min(elapsedMs, windowMs) : windowMs;

            // Nobody is the builder AND the second operator (2026-09-25) - see
            // the same filter in startTimer/handleBuilderChange.
            const batchSecondaryIds = secondaryBuilders
                .map((b) => Number(b.Id))
                .filter((id) => id !== Number(selectedUser?.Id ?? -1));
            // With no live build to read the crew from (its Start was never
            // recorded), the roster on screen is all there is - and nothing
            // ever asked the database whether those people were free. The
            // units are written closed, which RT-MCS's one-place trigger does
            // not look at, so check here rather than bill someone who is
            // timing on the phone at the same time.
            if (!crewStretches.length && batchSecondaryIds.length) {
                const open = await findOpenElsewhere(batchSecondaryIds, 0);
                if (open.length) {
                    throw new Error(
                        `Not submitted - ${open.map(describeOpenElsewhere).join("; ")}. ` +
                            "Drop them as 2nd operator, or finish it there first, then Submit again."
                    );
                }
            }
            // Item 6: maybeAskExtraUnits computed `remaining` from whatever
            // unitsBuilt was in scope when Submit was first pressed, then
            // awaited a human decision on a dialog that can stay open
            // indefinitely - another operator can finish real units on this
            // same harness while it waits. Re-fetch the built count NOW,
            // immediately before computing the excess to flag, so the
            // operator's EXTRA/SPREAD choice applies to the excess as it
            // actually stands at write time. If the gap has since closed to
            // 0, excessUnits comes out 0 and writeDistributedTimes flags
            // nothing (isExcessRow is never true for excessUnits === 0) -
            // nothing is excess, so no flag is silently wrong either way.
            // Overmold / Prebuild / Strip & Crimp re-count that step's own
            // rows (unitsDoneOnStep). A count that cannot be re-read falls
            // back to the one on screen (Build) or 0 rather than aborting a
            // batch whose time is real.
            const freshUnitsBuilt = decision ? await unitsDoneOnStep(true) : unitsBuilt;
            // The decision applies only to the EXCESS units - the ones past
            // what was actually still owed (item 4's rule).
            const excessUnits = decision ? unitsPastOrder(units, unitsTotal, freshUnitsBuilt ?? 0) : 0;
            const buildIds = await writeDistributedTimes({
                harnNumber: unitHarns?.[0] ?? selectedHarn,
                unitHarns,
                rev: packRev,
                builderId: selectedUser?.Id,
                timeTypeId: timerMode.id,
                units,
                startMs,
                endMs,
                workedMs,
                numberOfBuilders: batchSecondaryIds.length + 1,
                // Only used without the live build's segments (its Start was
                // never recorded): with them, each unit names the crew of the
                // pieces it got (crewSlices.ts).
                secondaryBuilderIds: batchSecondaryIds,
                unitDecision: decision ?? undefined,
                excessUnits,
                crewStretches,
                writeSegCrew: await crewTablePresent(),
                stepDoneByHarn: stepDone ?? undefined,
            });
            // execWrite, not execQuery: a dropped pause row here would silently
            // inflate the batch's times, and submitBatch's catch reports it.
            for (const pause of pauses) {
                await execWrite(
                    "INSERT INTO HARNBUILDTIMES (buildId, startTime, endTime, harnNumber, REV, builderId, timeTypeId, pauseReasonId) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                    [buildIds[0], pause.start, pause.end, unitHarns?.[0] ?? selectedHarn, packRev, selectedUser?.Id, 4, pause.reasonId],
                    { kind: "pause row" }
                );
            }
            setBatchPauses([]);
            setBatchCrew([]);
            if (pack?.packId && buildIds?.[0]) {
                // The session closes, pointing at its first unit (RT-MCS MarkPackSubmitted).
                await execWrite(
                    "UPDATE HARNPACKSESSION SET STATUS = 'SUBMITTED', SUBMITTED = ?, FIRSTBUILDID = ? WHERE PACKID = ? AND STATUS = 'OPEN'",
                    [formatTimestamp(new Date().toISOString()), buildIds[0], pack.packId],
                    { kind: "packaging session closed" }
                ).catch((e: any) => console.warn("packaging session not marked submitted:", e?.message ?? e));
            }
            window.electron.updateSharedData({ packSession: null });
            setPackSession(null);
            // The dropped build's bobbin changes go onto the first unit, like
            // its pauses - the discard above removed the id they pointed at.
            if (timerMode.id === BRAID_MODE && droppedBuildId > 0 && buildIds?.[0]) {
                await execWrite(
                    "UPDATE MSTIMERBOBBIN SET BUILDID = ? WHERE BUILDID = ?",
                    [buildIds[0], droppedBuildId],
                    { kind: "bobbin change link" }
                );
            }

            // Every row is on record: the clock is done NOW, before anything
            // that only reads. On 2026-09-14 a 17-unit Final Test saved all its
            // rows, the panel was shut down before this point, and the restart
            // brought 58:51 back onto the next harness - where Resume and Submit
            // would have charged it a second time.
            window.electron.timerReset();
            setCurrentBuildId(0);
            setCurrentSegmentId(0);
            setTimerDone(true);
            setPauseStart(null);

            await fetchTimes(selectedHarn, timerMode.id).catch(() => undefined);
            if (buildKit?.REV != null) {
                const n = await countOnRev(selectedHarn, timerMode.id, buildKit.REV).catch(() => null);
                if (n != null) setHarnBuilt(n);
            }
            setRefreshTrigger((prev) => prev + 1);
            setDbSuccess(`${units} units ✅`);
            setErr("");
            setPauseStart(null);
            // Same rule as a single submit: the pairing ends with the operation.
            releaseSecondOperator("batch submitted");
        } catch (e: any) {
            setErr(String(e?.message ?? e));
            setDbSuccess("Submit");
        }
    }

    /** Record the time on screen as a build of its own: the build row, its
     *  time row and ONE closed segment carrying the pause-free elapsed seconds
     *  from the main-process clock. Used when Submit finds no open segment to
     *  close, so the operator's time is written instead of abandoned. */
    async function recordAsNewBuild(unitDecision?: UnitDecision, stepDone?: 0 | 1) {
        const shared = await window.electron.getSharedData();
        const elapsedSeconds = Math.max(1, Math.round(Number(shared?.elapsedTime ?? 0) / 1000));
        const end = endTime || formatTimestamp(new Date().toISOString());
        const start =
            startTime ||
            formatTimestamp(new Date(new Date(end).getTime() - elapsedSeconds * 1000).toISOString());
        setDbSuccess("Recording...");
        // Nobody is the builder AND the second operator (2026-09-25).
        const newBuildSecondaryIds = secondaryBuilders
            .map((b) => Number(b.Id))
            .filter((id) => id !== Number(selectedUser?.Id ?? -1));
        // finding [5]: unitDecision now travels INTO /api/build/start and is
        // written by the server in the SAME transaction as the build+segment
        // insert, instead of a separate non-queueable UPDATE issued after the
        // fact. That UPDATE used to be able to fail (a transient lock) AFTER
        // the build/segment above had already committed, orphaning an open
        // segment with no id anywhere in app state to retry against - a Submit
        // retry then created a fresh orphan on top of it every time. Now the
        // decision either lands with the build or the whole build/start call
        // fails and nothing here was ever created.
        const created = await postApi("/api/build/start", {
            harnNumber: selectedHarn,
            rev: (await kitRevNow()) ?? undefined,
            builderId: selectedUser?.Id,
            timeTypeId: timerMode.id,
            numberOfBuilders: newBuildSecondaryIds.length + 1,
            secondaryBuilderIds: newBuildSecondaryIds,
            startTime: start,
            unitDecision,
        });
        if (stepDone != null) {
            // Before the segment closes, like unitDecision in submitTimeOnce:
            // a failure here leaves an open build Submit can be pressed on again.
            await execWrite("UPDATE HARNBUILDTIMES SET stepdone = ? WHERE buildId = ? AND timeTypeId <> 4", [stepDone, created.buildId]);
        }
        await execWrite(
            `UPDATE HARNBUILDSEGMENTS
                SET endTime = ?, accumSeconds = ?, heartbeatAt = ?, heartbeatState = 'PAUSE'
              WHERE segmentId = ? AND COALESCE(endTime, '') = ''`,
            [end, elapsedSeconds, end, created.segmentId],
            // Safe to hold and apply late: the build row above was created
            // successfully, so this segment id is real and will still be there.
            { kind: "closing a segment" }
        );
        // Pauses taken while there was no build row to hang them on (a batch
        // that turned single mid-run, or the pause that was never resumed).
        const pauses = [...batchPauses];
        if (pauseStart) pauses.push({ start: pauseStart, end, reasonId: sharedPauseReason?.Id });
        for (const pause of pauses) {
            await execWrite(
                "INSERT INTO HARNBUILDTIMES (buildId, startTime, endTime, harnNumber, REV, builderId, timeTypeId, pauseReasonId) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
                [created.buildId, pause.start, pause.end, selectedHarn, buildKit?.REV, selectedUser?.Id, 4, pause.reasonId],
                { kind: "pause row" }
            );
        }
        setBatchPauses([]);
    }

    // One Submit at a time. The button stays live while "Saving batch..." is
    // on it, and a second tap used to write every unit of the batch again.
    async function submitTime() {
        if (inFlight.submit) return;
        inFlight.submit = true;
        try {
            await submitTimeOnce();
        } finally {
            inFlight.submit = false;
        }
    }

    async function submitTimeOnce() {
        setDbSuccess("Checking...");
        if (isRunning) {
            setErr("Timer is still running");
            setDbSuccess("Submit");
            return;
        }
        // Normally already closed by Pause or End; a Braid restored after a
        // crash can reach Submit with a change still open. Braid only, so every
        // other Submit does not send a write it has no use for.
        if (timerMode.id === BRAID_MODE) await closeBobbin(true);
        const currentTime = displayTimer;
        if (currentTime === "00:00:00") {
            setErr("Timer is 00:00:00");
            setDbSuccess("Submit");
            return;
        }
        // Main's copy, not this render's. A build ended from another timer is
        // cleared in the background (reconcileLiveBuild, usually off the
        // heartbeat End itself sends), and a Submit pressed in that same
        // second still sees the old clock and no ids here - which used to fall
        // through to recordAsNewBuild and write a second copy of time RT-MCS
        // had already submitted (bench, 2026-10-07: End then Submit 0.7 s
        // apart). A clock main has reset has nothing to submit.
        const live = await window.electron.getSharedData();
        if (!(Number(live?.elapsedTime ?? 0) > 0)) {
            setDbSuccess("Submit");
            return;
        }
        // finding [1]: verify a segment id in shared state is still genuinely
        // open BEFORE dispatching to either path. This used to run only in
        // the single-submit branch below, so a stale currentBuildId reaching
        // submitBatch skipped it entirely - submitBatch's own
        // /api/build/discard then threw on an already-closed build and the
        // whole batch's real, unsubmitted time was lost instead of the clock
        // self-healing with the friendly "already submitted" notice. Batch
        // and single now share this one check.
        const idsPresent = typeof currentBuildId == "number" && currentBuildId > 0 && currentSegmentId > 0;
        if (idsPresent) {
            const staleCheck = await checkSegmentStatus(currentSegmentId, currentTime, timerMode.id);
            if (staleCheck.status === "closed") {
                // finding [2] (roll race): a crew-change roll closes THIS
                // segment id and opens a new one in one server transaction.
                // If that roll's commit lands in the gap between reading
                // currentSegmentId above and this query resolving,
                // staleCheck truthfully reports "closed" for an id that was
                // superseded, not submitted - the NEW segment is still
                // legitimately open. Re-read the freshest id before clearing;
                // only wipe the clock if it still names the id just checked.
                const fresh = await window.electron.getSharedData();
                if (Number(fresh?.currentSegmentId ?? 0) === currentSegmentId) {
                    // Closed from elsewhere is not the same as submitted
                    // (reconcileLiveBuild): ended by someone else, or still
                    // going in a newer segment with a changed crew - which the
                    // operator sees before pressing Submit again.
                    await settleClosedSegment(staleCheck.message ?? "");
                }
                setDbSuccess("Submit");
                return;
            }
        }

        // A packaging session always splits, whatever the Batch box says, and
        // so does a shared prebuild (one unit on each harness when unticked).
        if (batchMode || sharedPrebuild || (packSession?.buildId && packSession.buildId === Number(currentBuildId))) {
            await submitBatch();
            return;
        }
        setDbSuccess("Fetching...");
        try {
            // Extra-units question (Build mode only) - before any write, same
            // as the batch twin above.
            const decision = await maybeAskExtraUnits(1);
            if (decision === "CANCEL") {
                setDbSuccess("Submit");
                return;
            }
            const unitDecision = decision === "EXTRA" || decision === "SPREAD" ? decision : undefined;
            const stepAnswer = await maybeAskStepDone([selectedHarn]);
            if (stepAnswer === "CANCEL") {
                setDbSuccess("Submit");
                return;
            }
            const stepDone = stepAnswer ? stepAnswer[selectedHarn] : undefined;

            const timeObject: Partial<LoggedTime> = {
                startTime: startTime,
                endTime: endTime,
                harnNumber: selectedHarn,
            };
            // Close the segment this timer has been heartbeating. When there is
            // none on record, or the one on record vanished between the check
            // above and here, the time on screen is still real work: record it
            // as a build of its own. This used to return silently with the
            // button stuck on "Fetching..." and nothing written (2026-09-09: a
            // 28-minute Final Test whose ids still pointed at the previous,
            // submitted build).
            let closed: unknown = "nomatch";
            if (idsPresent) {
                if (unitDecision) {
                    // Written BEFORE writeTime closes the segment - see the
                    // matching comment in recordAsNewBuild. Not queueable and
                    // not caught here: a decision that failed to land must
                    // abort the submit, per Randy's spec, rather than close
                    // the segment silently unflagged.
                    await execWrite(
                        "UPDATE HARNBUILDTIMES SET unitDecision = ? WHERE buildId = ? AND timeTypeId <> 4",
                        [unitDecision, currentBuildId]
                    );
                }
                if (stepDone != null) {
                    // Before the close, and not caught - same as unitDecision.
                    await execWrite("UPDATE HARNBUILDTIMES SET stepdone = ? WHERE buildId = ? AND timeTypeId <> 4", [
                        stepDone,
                        currentBuildId,
                    ]);
                }
                closed = await writeTime(timeObject, currentBuildId, selectedUser?.Id);
            }
            if (closed === "nomatch") {
                // Keep recordAsNewBuild for the genuine no-ids case, and for the
                // rare race where the segment vanished in the instant between
                // the stale-check above and writeTime's own UPDATE. Never for a
                // build that is still on record: one ended from another timer
                // in that instant is already submitted, and recording it again
                // would be a second copy of the same time.
                const state = idsPresent ? await reconcileLiveBuild() : "missing";
                if (state === "ended" || state === "idle") {
                    setDbSuccess("Submit");
                    return;
                }
                if (state === "adopted") {
                    throw new Error(
                        "Not submitted - the crew was changed from another timer a moment ago. Check the builders and Submit again."
                    );
                }
                if (state !== "missing") {
                    throw new Error("Could not close the segment - nothing was written. Check the database and Submit again.");
                }
                await recordAsNewBuild(unitDecision, stepDone);
            } else if (!closed) {
                throw new Error("Could not close the segment - nothing was written. Check the database and Submit again.");
            }

            // Saved: done with the clock before anything that only reads (see
            // submitBatch - a restart between the write and the reset brought
            // the old time back onto the next harness, 2026-09-14).
            window.electron.timerReset();
            // The ids belong to the build just closed. Left in place, the next
            // timer that has no build of its own would write into this one.
            setCurrentBuildId(0);
            setCurrentSegmentId(0);
            setTimerDone(true);

            await fetchTimes(selectedHarn, timerMode.id).catch(() => undefined);
            // This job's run only - another job's builds of the same part number
            // must not finish this one (HYSC-10004 BA R3, 2026-10-07).
            let builtOnRev = harnBuilt + 1;
            if (buildKit?.REV != null) {
                const n = await countOnRev(selectedHarn, timerMode.id, buildKit.REV).catch(() => null);
                if (n != null) builtOnRev = n;
            }
            setHarnBuilt(builtOnRev);
            setRefreshTrigger((prev) => prev + 1); // ← triggers analytics to refresh
            setDbSuccess("Success✅");
            setErr("");
            setPauseStart(null);

            // The operation is over, so the pairing is too (Randy's rule: back
            // to one at the end of any timing operation - setup, build, final
            // test, teardown). Safe here: timerDone is already true, so the
            // builder-change effect will not try to roll a segment.
            releaseSecondOperator("timing operation submitted");

            if (harnTotal > 0 && builtOnRev >= harnTotal) {
                setDbSuccess("ALL BUILT ✅");
            }
        } catch (e: any) {
            setErr(e);
            setDbSuccess("Submit");
        }
    }

    const handleButtonClick = (button: "start" | "pause" | "end" | "submit") => {
        setActiveButton(button);
        if (button === "start") startTimer();
        if (button === "pause") pauseTimer();
        if (button === "end") resetTimer();
        if (button === "submit") submitTime();
    };

    /** One station command (see the poll above), with the buttons' own code. */
    async function runStationCommand(cmd: StationCommand): Promise<void> {
        const L = latest.current;
        const from = cmd.via === "phone" ? "the RT-MCS phone timer" : "the glasses";
        const errText = () => {
            const e = errRef.current as any;
            return e ? String(e?.message ?? e) : "";
        };
        const answer = async (status: "APPLIED" | "REFUSED", result: string) => {
            await postApi("/api/remote/answer", { id: cmd.cmdId, status, result }).catch((e) =>
                console.warn("station command answer failed:", e)
            );
        };
        if (Number(cmd.buildId) !== Number(L.currentBuildId)) return answer("REFUSED", "That build is no longer on this timer.");
        if (Number(cmd.byBuilderId) !== Number(L.selectedUser?.Id ?? 0))
            return answer("REFUSED", `This timer is ${L.selectedUser?.name ?? "someone else"}'s - control it there.`);
        if (inFlight.submit || inFlight.roll || disableButtons)
            return answer("REFUSED", "The timer is busy - try again in a moment.");
        if (extraUnitsPrompt || stepDonePrompt) return answer("REFUSED", "The timer is asking a question - answer it there.");

        if (cmd.action === "pause") {
            if (!L.isRunning) return answer("REFUSED", "The timer is not running.");
            if (!cmd.reasonId) return answer("REFUSED", "No pause reason was given.");
            // pauseTimer without the trip to the reason page: the reason came with
            // the command, preset the way the QuickBooks clock-out pause does it,
            // so Resume writes the pause row as usual.
            if (inFlight.roll) inFlight.stoppedDuringRoll = true;
            const at = formatTimestamp(new Date().toISOString());
            closeBobbin(false, at);
            window.electron.timerPause();
            setIsRunning(false);
            setActiveButton("pause");
            setPauseStart(at);
            setEndTime(at);
            window.electron.updateSharedData({ pauseReason: { Id: String(cmd.reasonId), name: cmd.reasonName ?? "" } });
            setErr(`Paused from ${from}: ${cmd.reasonName ?? ""}`);
            return answer("APPLIED", `Paused: ${cmd.reasonName ?? ""}`.trim());
        }
        if (cmd.action === "end") {
            if (!L.isRunning) return answer("REFUSED", "The timer is not running.");
            setActiveButton("end");
            resetTimer();
            setErr(`Stopped from ${from}`);
            return answer("APPLIED", "Stopped");
        }
        if (cmd.action === "resume") {
            if (L.isRunning) return answer("REFUSED", "The timer is already running.");
            setErr("");
            setActiveButton("start");
            await startTimer();
            const fresh = await window.electron.getSharedData();
            if (fresh?.isRunning) {
                setErr(`Resumed from ${from}`);
                return answer("APPLIED", "Resumed");
            }
            return answer("REFUSED", errText() || "The timer did not resume - check it there.");
        }
        if (cmd.action === "submit") {
            if (L.isRunning) return answer("REFUSED", "The timer is still running - stop or pause it first.");
            if (L.batchMode || sharedPrebuild || (packSession?.buildId && packSession.buildId === Number(L.currentBuildId)))
                return answer("REFUSED", "Finish on the timer: a batch, shared prebuild or packaging time is submitted there.");
            let p: any = {};
            try {
                p = cmd.payload ? JSON.parse(cmd.payload) : {};
            } catch {
                p = {};
            }
            if (p?.units != null && Number(p.units) !== 1)
                return answer("REFUSED", "Finish on the timer: it records one unit unless Batch is ticked there.");
            remoteAnswerRef.current = {
                decision: p?.decision === "EXTRA" || p?.decision === "SPREAD" ? p.decision : null,
                stepDone: p?.stepDone && typeof p.stepDone === "object" ? p.stepDone : null,
                needs: null,
            };
            let needs: string | null = null;
            setErr("");
            setActiveButton("submit");
            try {
                await submitTime();
            } finally {
                needs = remoteAnswerRef.current?.needs ?? null;
                remoteAnswerRef.current = null;
            }
            const fresh = await window.electron.getSharedData();
            if (fresh?.timerDone === true && !(Number(fresh?.currentBuildId ?? 0) > 0)) {
                setErr(`Submitted from ${from}`);
                return answer("APPLIED", "Submitted 1 unit");
            }
            if (needs) return answer("REFUSED", `Finish on the timer: ${needs}`);
            return answer("REFUSED", errText() || "Not submitted - finish on the timer.");
        }
        return answer("REFUSED", `Unknown command ${cmd.action}.`);
    }
    stationCmdRunner.current = runStationCommand;


    return (
        <div className="timing-page">
            <div id="buttons">
                <button
                    id="start-button"
                    className={activeButton === "start" ? "pressed" : ""}
                    onClick={() => handleButtonClick("start")}
                    disabled={disableButtons || clockBlocked || dbBlocked}
                >
                    {/* "Clocked Out" used to be this button's label, which put
                        the words on a GREEN button - the colour that means go -
                        while Start was refusing to work (Randy, 2026-09-11).
                        Start now just says what it would do, and the clocked-out
                        state is shown on Pause, where the timer actually is. */}
                    {dbBlocked
                        ? "No Database"
                        : isRunning
                        ? "Running"
                        : displayTimer === "00:00:00"
                        ? "Start"
                        : "Resume"}
                </button>
                <button
                    id="pause-button"
                    className={`${activeButton === "pause" ? "pressed" : ""}${
                        clockBlocked ? " clocked-out" : ""
                    }`.trim()}
                    onClick={() => handleButtonClick("pause")}
                    disabled={!isRunning || disableButtons}
                >
                    {clockBlocked ? "Clocked Out" : "Pause"}
                </button>
                <button
                    id="end-button"
                    className={activeButton === "end" ? "pressed" : ""}
                    onClick={() => {
                        handleButtonClick("end");
                        setDisabledButtons(true);
                        setTimeout(() => {
                            setDisabledButtons(false);
                        }, 100);
                    }}
                    disabled={disableButtons}
                >
                    End
                </button>
                <hr id="colour-indicator" />
                <button
                    id="submit-time-button"
                    className={activeButton === "submit" ? "pressed" : ""}
                    onClick={() => handleButtonClick("submit")}
                    disabled={disableButtons || disableSubmit}
                >
                    {dbSuccess}
                </button>
            </div>
            <div id="error-timer">
                {/* The logo lives IN the top row rather than absolutely
                    positioned over it: as an overlay it sat on top of the
                    Harness and Job buttons on any panel narrower than about
                    1100px (Randy, 2026-09-08). space-between cannot overlap. */}
                <div id="nav-buttons">
                    <div id="nav-button-group">
                        <TimerButton />
                        <SettingsButton />
                        <ChooseHarnessButton />
                        <ChooseKitButton />
                    </div>
                    <RTLogo />
                </div>
                <p id="timer">{displayTimer}</p>

                <div className="harn-info-and-close-button">
                    <div className="harn-build-info">
                        <p id="current-build-pn">
                            Part #: {selectedHarn}
                            {unitsLabel && <span id="harn-units">{unitsLabel}</span>}
                        </p>
                        {/* The "Timer Mode: ..." line that used to sit here said
                            the same thing as the dropdown immediately below it.
                            Dropped rather than duplicated: this column has to
                            fit a 735px panel with a warning banner up, and the
                            Builder row needed the space more. */}
                    </div>
                    <TimerModeDropdown/>
                    {sharedPrebuild && (
                        <p className="shared-prebuild-note">
                            Shared prebuild: {sharedPrebuild.members.join(" + ")} -{" "}
                            {batchMode ? Math.max(1, Math.floor(batchUnits)) : 1} of each, time split evenly
                        </p>
                    )}
                    <PrimaryOperator />
                    <SecondOperator />
                    {(packing || (features.sharedSessions && !!packSession && !timerDone)) && (
                        <PackagingSession
                            open={packPickerOpen}
                            setOpen={setPackPickerOpen}
                            idle={timerDone}
                            draft={packDraft}
                            setDraft={setPackDraft}
                            session={!timerDone ? packSession : null}
                        />
                    )}
                    <div
                        className="batch-controls"
                        style={packing || (features.sharedSessions && !!packSession && !timerDone) ? { display: "none" } : undefined}
                    >
                        <label className="batch-toggle">
                            {/* Usable mid-run (Randy, 2026-09-09): a single build
                                switched to batch is converted at Submit, a batch
                                switched to single is recorded as one build.
                                Setup and Teardown lock it ON (Randy, 2026-09-25) -
                                neither is ever a per-unit timer - so the checkbox
                                is disabled there; the forcedBatchLatest effect
                                above is the backstop for anything that could
                                still flip it off. */}
                            <input
                                type="checkbox"
                                checked={batchMode}
                                disabled={alwaysBatchMode(timerMode.id)}
                                onChange={(e) => {
                                    if (alwaysBatchMode(timerMode.id)) return;
                                    setBatchMode(e.target.checked);
                                }}
                            />
                            Batch: one time across all units
                        </label>
                        {batchMode && (
                            <label className="batch-units">
                                Units:
                                <input
                                    type="number"
                                    min={1}
                                    value={batchUnits}
                                    onChange={(e) => setBatchUnits(Number(e.target.value))}
                                />
                            </label>
                        )}
                        {timerMode.id === BRAID_MODE && !timerDone && (
                            <button
                                type="button"
                                className={`bobbin-button${bobbinStart ? " open" : ""}`}
                                onClick={() => (bobbinStart ? closeBobbin() : startBobbin())}
                                disabled={!bobbinStart && (!isRunning || dbBlocked)}
                            >
                                {bobbinStart ? `Bobbin change ${bobbinClock} - braid clock stopped - tap when done` : "Bobbin Change"}
                            </button>
                        )}
                    </div>
                </div>

                {clockStale && !dbBlocked && (
                    <p className="db-warning clock-stale">
                        QuickBooks clock check is down - clocking out will NOT pause this timer.
                        Pause it yourself when you leave.
                    </p>
                )}
                {dbBlocked && (
                    <p className="db-warning">
                        The database cannot be written to right now. Time started here would not be
                        recorded, so Start is held until it comes back.
                    </p>
                )}
                {/* Held, not lost. Deliberately calmer than the two warnings
                    above it: nothing has gone wrong that the operator has to
                    act on, and it disappears on its own once the database has
                    taken every one of them. */}
                {pendingWrites > 0 && (
                    <p className="db-pending">
                        Database connection issue. {pendingWrites}{" "}
                        {pendingWrites === 1 ? "change" : "changes"} saved on this panel, and will
                        upload as soon as the database is back. Keep timing.
                    </p>
                )}
                {rejectedWrites > 0 && (
                    <p className="db-warning">
                        {rejectedWrites} {rejectedWrites === 1 ? "change was" : "changes were"}{" "}
                        refused by the database and will NOT upload. Get someone before this harness
                        is submitted.
                    </p>
                )}
                {heartbeatError && (
                    <p className="db-warning">
                        This time is NOT being saved - {heartbeatError}. Note where you are and get
                        someone before you keep timing.
                    </p>
                )}
                <p id="error-message">{err}</p>
                {releaseOffer && (
                    <div className="release-offer">
                        <button
                            type="button"
                            className={`release-offer-button${confirmingRelease ? " armed" : ""}`}
                            onClick={() => void releaseBlocking()}
                        >
                            {/* Short when armed, so the row keeps its height and
                                nothing above it moves between the two taps. */}
                            {confirmingRelease ? "Tap again to confirm" : describeBlockingTime(releaseOffer.blocked)}
                        </button>
                        <button
                            type="button"
                            className="release-offer-cancel"
                            onClick={() => {
                                setReleaseOffer(null);
                                setConfirmingRelease(false);
                            }}
                        >
                            Cancel
                        </button>
                    </div>
                )}
            </div>
            {/* Fixed to the viewport, not a grid/flex child: it can never be
                pushed into a control by row growth (second operator, a
                warning banner), and pointer-events:none keeps it out of the
                touch path even if the corner is ever tight. Scoped by the
                .timing-page ancestor because every stylesheet in this app is
                global (see the #error-timer comment above) - a bare
                #app-version-tag rule would leak onto other pages. */}
            <p id="app-version-tag" aria-hidden="true">
                RT Timing - v{__APP_VERSION__}
            </p>
            {/* Extra-units question (item 4, Build mode only): asked BEFORE any
                write when a submit would cover more units than the schedule has
                left. Local to this page - unlike the carryover lock, both
                submit paths that need it (submitTime, submitBatch) only ever
                run from here. */}
            {/* Timer:PausedFree: a Start that leaves a paused build waiting
                (RT-MCS phone: "Leave it paused?"). Same card as the
                extra-units question below. */}
            {pausedWarn && (
                <div className="extra-units-backdrop" role="dialog" aria-modal="true" aria-label="Leave it paused">
                    <div className="extra-units-card">
                        <p className="extra-units-body">{pausedWarn.text}</p>
                        <div className="extra-units-buttons">
                            <button type="button" id="paused-warn-start" onClick={() => answerPausedWarn(true)}>
                                Start anyway
                            </button>
                            <button type="button" id="paused-warn-cancel" onClick={() => answerPausedWarn(false)}>
                                Cancel
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {stepDonePrompt && (
                <div className="extra-units-backdrop" role="dialog" aria-modal="true" aria-label="Step finished">
                    <div className="extra-units-card">
                        <p className="extra-units-body">Finished this step for these units?</p>
                        <p className="step-done-step">{stepDonePrompt.step}</p>
                        <div className="step-done-rows">
                            {stepDonePrompt.rows.map((r) => (
                                <label key={r.pn} className="step-done-row">
                                    <input
                                        type="checkbox"
                                        checked={r.done}
                                        onChange={(e) =>
                                            setStepDonePrompt((p) =>
                                                p && {
                                                    ...p,
                                                    rows: p.rows.map((x) => (x.pn === r.pn ? { ...x, done: e.target.checked } : x)),
                                                }
                                            )
                                        }
                                    />
                                    {r.pn} - {r.units} {r.units === 1 ? "unit" : "units"} {r.done ? "finished" : "part only"}
                                </label>
                            ))}
                        </div>
                        <div className="extra-units-buttons">
                            <button type="button" id="step-done-submit" onClick={() => answerStepDone(true)}>
                                Submit
                            </button>
                            <button type="button" id="step-done-cancel" onClick={() => answerStepDone(false)}>
                                Cancel
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {extraUnitsPrompt && (
                <div className="extra-units-backdrop" role="dialog" aria-modal="true" aria-label="Extra units">
                    {extraUnitsPrompt.step ? (
                    // Overmold / Prebuild / Strip & Crimp - the RT-MCS phone's
                    // wording (FloorTimer.cs submitSheet, Randy 2026-11-16).
                    <div className="extra-units-card">
                        <p className="extra-units-body">
                            <strong>{extraUnitsPrompt.step.name}: more than the order needs?</strong>
                            <br />
                            {`${extraUnitsPrompt.harn} already has ${extraUnitsPrompt.step.done} of ${extraUnitsPrompt.qty} unit(s) of ${extraUnitsPrompt.step.name} - this submits ${extraUnitsPrompt.units}.`}
                        </p>
                        <div className="extra-units-buttons">
                            <button type="button" id="extra-units-spread" onClick={() => answerExtraUnits("SPREAD")}>
                                Within the {extraUnitsPrompt.qty} - more time on the same harnesses
                            </button>
                            <button type="button" id="extra-units-extra" onClick={() => answerExtraUnits("EXTRA")}>
                                Additional harnesses past the {extraUnitsPrompt.qty}
                            </button>
                            <button type="button" id="extra-units-cancel" onClick={() => answerExtraUnits("CANCEL")}>
                                Cancel
                            </button>
                        </div>
                    </div>
                    ) : (
                    <div className="extra-units-card">
                        <p className="extra-units-body">
                            {extraUnitsPrompt.remaining <= 0
                                ? `All ${extraUnitsPrompt.qty} ${extraUnitsPrompt.harn} are already built`
                                : `Only ${extraUnitsPrompt.remaining} of ${extraUnitsPrompt.qty} ${extraUnitsPrompt.harn} are left to build - this submit is ${extraUnitsPrompt.units}`}
                        </p>
                        <div className="extra-units-buttons">
                            <button type="button" id="extra-units-extra" onClick={() => answerExtraUnits("EXTRA")}>
                                Extra harnesses were built
                            </button>
                            <button type="button" id="extra-units-spread" onClick={() => answerExtraUnits("SPREAD")}>
                                Spread this time across the {extraUnitsPrompt.qty}
                            </button>
                            <button type="button" id="extra-units-cancel" onClick={() => answerExtraUnits("CANCEL")}>
                                Cancel
                            </button>
                        </div>
                    </div>
                    )}
                </div>
            )}
        </div>
    );
}

export default TimingPage;
