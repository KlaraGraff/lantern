import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";

// Platform identity is read in one place, `src/services/platform.ts`, and the
// rest of the app asks it for capabilities (D-005). A UA sniff or a direct OS
// plugin call anywhere else is a second answer that can disagree with it —
// iPadOS, for one, reports "Macintosh". A real exception carries an
// `eslint-disable-next-line` with a `platform-check-exempt: <why>` comment.
const PLATFORM_SNIFF_SELECTORS = [
  {
    selector: "MemberExpression[object.name='navigator'][property.name=/^(userAgent|userAgentData|platform)$/]",
    message: "Read the platform from src/services/platform.ts instead of sniffing navigator.",
  },
  {
    selector: "MemberExpression[object.property.name='navigator'][property.name=/^(userAgent|userAgentData|platform)$/]",
    message: "Read the platform from src/services/platform.ts instead of sniffing navigator.",
  },
  {
    selector: "VariableDeclarator[init.name='navigator'] > ObjectPattern > Property[key.name=/^(userAgent|userAgentData|platform)$/]",
    message: "Read the platform from src/services/platform.ts instead of sniffing navigator.",
  },
];
const OS_PLUGIN_IMPORT = {
  name: "@tauri-apps/plugin-os",
  message: "Only src/services/platform.ts calls the OS plugin; ask it for a capability instead.",
};
// Every icon comes through `src/components/icons.ts`, which gives the whole
// app one line weight. An icon package imported anywhere else is a second look.
const ICON_PACKAGE_IMPORTS = ["@phosphor-icons/react", "lucide-react"].map((name) => ({
  name,
  message: "Import icons from src/components/icons.ts; add a missing one there.",
}));

export default tseslint.config(
  { ignores: ["dist", "src-tauri"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-hooks/set-state-in-effect": "off",
      "react-refresh/only-export-components": [
        "warn",
        { allowConstantExport: true },
      ],
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/services/platform.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [OS_PLUGIN_IMPORT, ...ICON_PACKAGE_IMPORTS] }],
      "no-restricted-syntax": ["error", ...PLATFORM_SNIFF_SELECTORS],
    },
  },
  {
    // Flat config replaces a rule's options per file, so each exception
    // restates the half that still applies to it.
    files: ["src/services/platform.ts"],
    rules: { "no-restricted-imports": ["error", { paths: ICON_PACKAGE_IMPORTS }] },
  },
  {
    files: ["src/components/icons.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: [OS_PLUGIN_IMPORT] }],
      // Every export is a component, built by `ink()`; the rule can't see that.
      "react-refresh/only-export-components": "off",
    },
  },
  {
    files: ["src/components/settings/**/*.{ts,tsx}"],
    rules: {
      // Flat config replaces a rule's options per file rather than merging
      // them, so the platform selectors are repeated here.
      "no-restricted-syntax": [
        "error",
        ...PLATFORM_SNIFF_SELECTORS,
        {
          selector: "JSXAttribute[name.name='role'][value.value='switch']",
          message: "Use the shared ui/Toggle component instead of implementing a switch in settings.",
        },
      ],
    },
  },
);
