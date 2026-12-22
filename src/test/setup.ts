import "@testing-library/jest-dom";

// Set, so vi.unstubAllEnvs() can put it back: on Windows, removing TZ leaves the stubbed zone active.
process.env.TZ ??= Intl.DateTimeFormat().resolvedOptions().timeZone;

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  }),
});
