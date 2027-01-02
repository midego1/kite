/**
 * What Chromium reports when an observer's callback resizes something it has already reported in this frame. The rest
 * is delivered in the next frame: nothing failed and no code threw. (Older versions said "loop limit exceeded".) The
 * e2e dev server keeps it from raising the error overlay (e2e/vite.config.ts).
 */
export const RESIZE_OBSERVER_NOTICE = "ResizeObserver loop completed with undelivered notifications.";
