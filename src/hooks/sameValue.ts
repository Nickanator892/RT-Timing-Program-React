// Structural equality for values that cross the shared-data IPC (structured
// clone: primitives, arrays, plain objects, Dates). Every broadcast from main
// hands each window a FRESH clone of every key, so a plain !== says "changed"
// for every object key once a second while the clock runs - and the whole
// timing page re-rendered and re-ran its object-keyed effects that often on
// the Pi (2026-11-28, "screens and buttons very slow").
export function sameValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (a instanceof Date || b instanceof Date) {
        return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
    }
    const aArr = Array.isArray(a);
    if (aArr !== Array.isArray(b)) return false;
    if (aArr) {
        const x = a as unknown[];
        const y = b as unknown[];
        if (x.length !== y.length) return false;
        for (let i = 0; i < x.length; i++) if (!sameValue(x[i], y[i])) return false;
        return true;
    }
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    const kx = Object.keys(x);
    if (kx.length !== Object.keys(y).length) return false;
    for (const k of kx) {
        if (!Object.prototype.hasOwnProperty.call(y, k)) return false;
        if (!sameValue(x[k], y[k])) return false;
    }
    return true;
}
