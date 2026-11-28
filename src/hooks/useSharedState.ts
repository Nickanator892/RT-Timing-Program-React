import { useEffect, useState, useCallback, useRef } from "react";
import { sameValue } from "./sameValue";

export function useSharedState<T>(key: string, initialValue: T) {
    const [value, setValue] = useState<T>(initialValue);
    const [isInitialized, setIsInitialized] = useState(false);
    // The last value this hook took, to drop broadcasts that carry the same
    // thing again (see sameValue). A broadcast that differs - an echo of an
    // older value included - still goes through exactly as before.
    const current = useRef<T>(initialValue);
    const take = useCallback((next: T) => {
        if (sameValue(current.current, next)) return;
        current.current = next;
        setValue(next);
    }, []);

    useEffect(() => {
        const loadInitialData = async () => {
            try {
                const sharedData = await window.electron.getSharedData();
                if (sharedData && sharedData[key] !== undefined) {
                    take(sharedData[key]);
                }
                setIsInitialized(true);
            } catch (error) {
                console.error("Failed to load shared data:", error);
                setIsInitialized(true);
            }
        };

        loadInitialData();
    }, [key, take]);

    useEffect(() => {
        const unsubscribe = window.electron.onSharedDataChanged((sharedData: any) => {
            if (sharedData && sharedData[key] !== undefined) {
                take(sharedData[key]);
            }
        });

        return unsubscribe;
    }, [key, take]);

    const updateValue = useCallback((newValue: T | ((prev: T) => T)) => {
        setValue(prev => {
            const updated = typeof newValue === "function"
                ? (newValue as (prev: T) => T)(prev)
                : newValue;

            current.current = updated;
            window.electron.updateSharedData({ [key]: updated });

            return updated;
        });
    }, [key]);

    return [value, updateValue, isInitialized] as const;
}
