import { useEffect, useRef, useState } from "react";
import { useSharedState } from "./useSharedState";

export function useSyncedTimer() {
    const [displayTimer] = useSharedState<string>("displayTimer", "00:00:00");
    const [elapsedTime] = useSharedState<number>("elapsedTime", 0);
    const [isRunning] = useSharedState<boolean>("isRunning", false);
    // A bobbin change holds the braid clock while the build stays running
    // (main.js timer-hold): show the frozen value, don't count on locally.
    const [timerHeld] = useSharedState<boolean>("timerHeld", false);
    const ticking = isRunning && !timerHeld;
    const [localDisplay, setLocalDisplay] = useState(displayTimer);
    const timeoutRef = useRef<number | null>(null);
    const baseTimeRef = useRef<number>(0);
    const baseElapsedRef = useRef<number>(0);

    function formatTime(ms: number): string {
        const totalSeconds = Math.floor(ms / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(
            seconds
        ).padStart(2, "0")}`;
    }

    // Sync base time whenever main process broadcasts
    useEffect(() => {
        baseTimeRef.current = Date.now();
        baseElapsedRef.current = elapsedTime;
        setLocalDisplay(displayTimer);
    }, [displayTimer, elapsedTime]);

    // Count on locally between broadcasts when running (and not held). The
    // display only changes once a second, so wake once a second, just after
    // the next whole second - not every animation frame. A frame loop kept the
    // Pi's renderer and GPU drawing 40-60 frames a second for a digit that
    // moves once (2026-11-28); main's own 1 s broadcast still corrects it.
    useEffect(() => {
        const stop = () => {
            if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
            timeoutRef.current = null;
        };
        if (!ticking) {
            stop();
            setLocalDisplay(displayTimer); // sync display when stopped
            return;
        }

        if (elapsedTime === 0 && displayTimer === "00:00:00") return;

        // Immediately set the correct time before counting on
        baseTimeRef.current = Date.now();
        baseElapsedRef.current = elapsedTime;
        setLocalDisplay(displayTimer);

        function tick() {
            const localElapsed = baseElapsedRef.current + (Date.now() - baseTimeRef.current);
            setLocalDisplay(formatTime(localElapsed));
            const toNextSecond = 1000 - (localElapsed % 1000);
            timeoutRef.current = window.setTimeout(tick, toNextSecond + 15);
        }

        const first = baseElapsedRef.current % 1000;
        timeoutRef.current = window.setTimeout(tick, 1000 - first + 15);
        return stop;
    }, [ticking, elapsedTime]);

    return localDisplay;
}
