/** Only fixed efforts have a rank. Adaptive is a request policy, not a tier above Ultra. */
export const FIXED_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const SELECTABLE_EFFORTS = [...FIXED_EFFORTS, "adaptive"] as const;
/** Every effort that a request can state. */
export const REASONING_EFFORTS = ["off", ...SELECTABLE_EFFORTS] as const;
