import { getDefaultColorMode, type ColorMode } from "./environment.js";

/** Colors parts of a text for a terminal, with the colors of Helm. */
export interface Colors {
  header(text: string): string;
  namespace(text: string): string;
  status(status: string): string;
}

/** Colors are used for terminals only, unless the mode says otherwise. */
export function getColors(mode: ColorMode = getDefaultColorMode()): Colors {
  const isEnabled = mode === "always" || mode === "auto" && process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb";
  const paint = (text: string, start: number, end = 0): string => isEnabled ? `\u001b[${start}m${text}\u001b[${end}m` : text;
  return {
    header: (text) => paint(text, 1, 22),
    namespace: (text) => paint(text, 36),
    status: (status) => {
      const color = statusColors.get(status);
      return color === undefined ? status : paint(status, color);
    },
  };
}

const [red, green, yellow] = [31, 32, 33];
const statusColors: ReadonlyMap<string, number> = new Map([
  ["deployed", green], ["failed", red], ["unknown", red],
  ["pending-install", yellow], ["pending-upgrade", yellow], ["pending-rollback", yellow], ["uninstalling", yellow],
]);
