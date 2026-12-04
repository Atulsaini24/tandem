import js from "@eslint/js";
import tseslint from "typescript-eslint";

// The demo-video scripts are plain Node + in-page browser code (no TypeScript, no bundler).
const demoGlobals = Object.fromEntries(
  ["process", "Buffer", "console", "setTimeout", "setInterval", "clearTimeout", "URL", "document", "window", "navigator", "innerWidth", "innerHeight", "devicePixelRatio", "HTMLVideoElement", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "performance"].map((name) => [name, "readonly"]),
);

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/.turbo/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  { files: ["apps/e2e/demo/**/*.mjs"], languageOptions: { globals: demoGlobals } },
);
